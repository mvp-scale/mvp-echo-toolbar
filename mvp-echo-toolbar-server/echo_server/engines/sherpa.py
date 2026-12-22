"""sherpa-onnx engines, in process. Transducer (Parakeet, Fluid, Redux, Phonon) and NeMo CTC (110M)."""
from __future__ import annotations

import logging
import os
import re
import sys
import tempfile
import time
from contextlib import contextmanager
from pathlib import Path
from typing import Optional

import numpy as np

from ..types import DecodeResult, EngineFault, ModelError, ModelSpec, TimedWord

log = logging.getLogger("echo.sherpa")

FRAME_S = 0.08         # one encoder frame; used for a word's end time
MIN_SAMPLES = 1600     # under 0.1 s there is nothing to decode
UNK = "<unk>"          # the fp16 files write it into real speech


@contextmanager
def _chdir(path: Path):
    """sherpa may open .data sidecars relative to the working folder: stand in the model folder while loading."""
    old = os.getcwd()
    os.chdir(path)
    try:
        yield
    finally:
        os.chdir(old)


# sherpa does NOT raise when CUDA cannot start: it prints this on the C stderr and runs on the CPU.
# Measured on a box with no GPU (sherpa-onnx 2.0.4 CUDA wheel): "Failed to enable CUDA ... Fallback to cpu".
_CUDA_FALLBACK_MARKERS = ("Failed to enable CUDA", "Fallback to cpu")


@contextmanager
def _capture_stderr():
    """Collect what native code writes to file descriptor 2 while loading, then pass it through."""
    box = {"text": ""}
    try:
        sys.stderr.flush()
    except Exception:
        pass
    saved = os.dup(2)
    tmp = tempfile.TemporaryFile()
    os.dup2(tmp.fileno(), 2)
    try:
        yield box
    finally:
        os.dup2(saved, 2)
        os.close(saved)
        tmp.seek(0)
        box["text"] = tmp.read().decode("utf-8", "replace")
        tmp.close()
        if box["text"]:
            try:
                os.write(2, box["text"].encode("utf-8", "replace"))
            except OSError:
                pass


def _path(spec: ModelSpec, arg: str) -> str:
    f = spec.file_for_arg(arg)
    if f is None:
        raise ModelError(f"{spec.id}: the model description has no file for {arg}")
    p = Path(spec.model_dir) / f.name
    if not p.is_file():
        raise ModelError(f"{spec.id}: the file {f.name} is missing from {spec.model_dir}")
    return str(p)


def words_from_result(text: str, tokens: list[str], times: list[float]) -> Optional[list[TimedWord]]:
    """A token that starts with a space (or the word-piece mark) starts a new word."""
    if not tokens or len(tokens) != len(times):
        return None
    words: list[list] = []   # [text, start, last_token_time]
    space = False            # a word break seen, possibly on a token with no text of its own
    for tok, t in zip(tokens, times):
        space = space or tok[:1] in (" ", "\u2581")
        piece = tok.replace("\u2581", " ").replace(UNK, "").strip()
        if not piece:
            continue
        if space or not words:
            words.append([piece, float(t), float(t)])
        else:
            words[-1][0] += piece
            words[-1][2] = float(t)
        space = False
    out = []
    for i, (w, s, last) in enumerate(words):
        end = last + FRAME_S
        if i + 1 < len(words):
            end = min(end, words[i + 1][1])
        out.append(TimedWord(text=w, start_time=s, end_time=max(end, s)))
    return out or None


class _Sherpa:
    def __init__(self):
        self._rec = None
        self._info: dict = {}

    # subclasses build the recognizer
    def _build(self, sherpa_onnx, spec: ModelSpec, provider: str, threads: int):
        raise NotImplementedError

    def load(self, spec: ModelSpec, provider: str, threads: int) -> None:
        if spec.model_dir is None:
            raise ModelError(f"{spec.id}: the model folder is not set; fetch the model first")
        try:
            import sherpa_onnx
        except ImportError as e:
            raise ModelError(f"sherpa-onnx is not installed: {e}") from None
        t0 = time.perf_counter()
        native = ""
        try:
            with _chdir(Path(spec.model_dir)), _capture_stderr() as cap:
                self._rec = self._build(sherpa_onnx, spec, provider, threads)
            native = cap["text"]
        except ModelError:
            raise
        except Exception as e:   # sherpa raises RuntimeError / ValueError for bad files or a failed provider
            raise ModelError(f"{spec.id}: the model did not load with provider {provider}: {e}") from None
        if provider == "cuda" and any(m in native for m in _CUDA_FALLBACK_MARKERS):
            self._rec = None
            reason = next((ln for ln in native.splitlines() if "cannot open shared object" in ln or "Failed to enable CUDA" in ln), "")
            short = reason.split("with error:")[-1].strip()[:200] or "CUDA could not start"
            raise ModelError(f"{spec.id}: CUDA was asked for but could not start, and sherpa fell back to the CPU ({short})")
        self._info = {"provider": provider, "load_ms": int((time.perf_counter() - t0) * 1000),
                      "model_id": spec.id, "variant": spec.variant}
        log.info("loaded %s (%s) on %s in %d ms", spec.id, spec.variant, provider, self._info["load_ms"])

    def _result(self, stream, words: bool) -> DecodeResult:
        r = stream.result
        text = re.sub(" {2,}", " ", (r.text or "").replace(UNK, "")).strip()
        w = None
        if words:
            try:
                w = words_from_result(text, list(r.tokens), list(r.timestamps))
            except Exception:
                w = None
        return DecodeResult(text=text, words=w)

    def decode(self, pcm: np.ndarray, words: bool) -> DecodeResult:
        if self._rec is None:
            raise EngineFault("the model is not loaded")
        if len(pcm) < MIN_SAMPLES:
            return DecodeResult(text="", words=None)
        try:
            s = self._rec.create_stream()
            s.accept_waveform(16000, np.ascontiguousarray(pcm, dtype=np.float32))
            self._rec.decode_stream(s)
            return self._result(s, words)
        except Exception as e:
            raise EngineFault(f"decode failed: {e}") from e

    def decode_batch(self, wins: list[np.ndarray], words: bool) -> Optional[list[DecodeResult]]:
        """One padded encoder run for the whole group. Only used when the row's batch is above 1."""
        if self._rec is None:
            raise EngineFault("the model is not loaded")
        try:
            streams = []
            for w in wins:
                s = self._rec.create_stream()
                s.accept_waveform(16000, np.ascontiguousarray(w, dtype=np.float32))
                streams.append(s)
            self._rec.decode_streams(streams)
            return [self._result(s, words) for s in streams]
        except Exception as e:
            raise EngineFault(f"batch decode failed: {e}") from e

    def info(self) -> dict:
        return dict(self._info)


class Transducer(_Sherpa):
    def _build(self, sherpa_onnx, spec, provider, threads):
        return sherpa_onnx.OfflineRecognizer.from_transducer(
            encoder=_path(spec, "--encoder"), decoder=_path(spec, "--decoder"),
            joiner=_path(spec, "--joiner"), tokens=_path(spec, "--tokens"),
            num_threads=threads, provider=provider,
            model_type=spec.model_type or "nemo_transducer", decoding_method="greedy_search")


class NemoCtc(_Sherpa):
    def _build(self, sherpa_onnx, spec, provider, threads):
        return sherpa_onnx.OfflineRecognizer.from_nemo_ctc(
            model=_path(spec, "--nemo-ctc-model"), tokens=_path(spec, "--tokens"),
            num_threads=threads, provider=provider)
