"""Audio in: ffmpeg decodes anything it can read to 16 kHz mono float32. No filters (house rule)."""
from __future__ import annotations

import subprocess
from pathlib import Path

import numpy as np

from .types import SAMPLE_RATE, AudioDecodeError

FFMPEG = "ffmpeg"
TIMEOUT_S = 60


def _args(src: str) -> list[str]:
    return [FFMPEG, "-nostdin", "-hide_banner", "-loglevel", "error", "-i", src,
            "-ac", "1", "-ar", "16000", "-f", "f32le", "-"]


def _finish(proc: subprocess.CompletedProcess) -> np.ndarray:
    if proc.returncode != 0:
        msg = proc.stderr.decode("utf-8", "replace").strip().splitlines()
        raise AudioDecodeError("ffmpeg cannot read this audio" + (f": {msg[-1]}" if msg else ""))
    data = proc.stdout
    if len(data) < 4:
        raise AudioDecodeError("the audio has no samples")
    return np.frombuffer(data[: len(data) - len(data) % 4], dtype="<f4").astype(np.float32, copy=True)


def decode_audio_file(path: str | Path, max_seconds: float | None = None) -> np.ndarray:
    args = _args(str(path))
    if max_seconds is not None:
        args[-1:-1] = ["-t", str(max_seconds + 1)]   # output option: stop just past the limit
    try:
        proc = subprocess.run(args, stdin=subprocess.DEVNULL, capture_output=True, timeout=TIMEOUT_S)
    except FileNotFoundError:
        raise AudioDecodeError("ffmpeg is not installed on the server") from None
    except subprocess.TimeoutExpired:
        raise AudioDecodeError(f"ffmpeg did not finish within {TIMEOUT_S} s") from None
    pcm = _finish(proc)
    if max_seconds is not None and len(pcm) > max_seconds * SAMPLE_RATE:
        raise AudioDecodeError(f"the audio is longer than the {max_seconds} s limit")
    return pcm


def decode_audio_bytes(data: bytes) -> np.ndarray:
    """Same, from memory (ffmpeg reads stdin). Some containers need a real file; prefer decode_audio_file."""
    args = _args("pipe:0")
    try:
        proc = subprocess.run(args[:1] + args[1:], input=data, capture_output=True)
    except FileNotFoundError:
        raise AudioDecodeError("ffmpeg is not installed on the server") from None
    return _finish(proc)
