"""Shared types and the engine seam. Every lane codes against this file only.

Cross-lane calls (who provides what):
  registry.resolve(cfg) -> ModelSpec                                   lane A
  fetch.ensure_model(spec, cfg, state=None) -> Path                    lane A (sets spec.model_dir)
  engines.create_engine(spec) -> Engine                                lane B
  audio.decode_audio_file(path) -> np.ndarray (16 kHz mono float32)    lane B
  longaudio.transcribe_long(engine, pcm, limits, *, should_stop=None) -> LongResult   lane B
  app.create_app(cfg, *, engine=None, spec=None, state=None, loader=None) -> FastAPI  lane C
"""
from __future__ import annotations

import threading
from dataclasses import dataclass, field
from pathlib import Path
from typing import Callable, Optional, Protocol, runtime_checkable

import numpy as np

SAMPLE_RATE = 16000


# ---------- errors ----------
class EchoError(Exception):
    """Base class for server errors."""


class ModelError(EchoError):
    """The model cannot be resolved, fetched, verified or loaded. The message is plain English."""


class UnsupportedEngineError(ModelError):
    """The model needs an engine that is not built yet (see research/NON-SHERPA-GPU.md)."""


class AudioDecodeError(EchoError):
    """ffmpeg cannot read the uploaded audio. Maps to HTTP 400 (a retry would not help)."""


class EngineFault(EchoError):
    """The engine failed while decoding. Maps to HTTP 500."""


# ---------- decode results ----------
@dataclass
class TimedWord:
    text: str
    start_time: float
    end_time: float


@dataclass
class DecodeResult:
    text: str
    words: Optional[list[TimedWord]] = None  # None = this engine gave no word times


@dataclass
class LongResult:
    text: str
    duration: float  # seconds of audio = samples / 16000
    windows: int = 1
    merged_by: str = "single"  # "single" | "words" | "text"


# ---------- model description (what lane A produces, lane B consumes) ----------
@dataclass
class FileSpec:
    name: str                       # file name on disk, inside the model folder
    bytes: Optional[int] = None
    sha256: Optional[str] = None
    arg: Optional[str] = None       # registry flag, e.g. "--encoder", "--tokens"
    sidecar_of: Optional[str] = None  # .data file that sits beside this parent file
    url: Optional[str] = None       # direct download (HF resolve URL), when not from an archive


@dataclass
class ArchiveSpec:
    url: str
    bytes: int
    sha256: str
    format: str = "tar.bz2"
    strip: int = 1
    root: str = ""                  # folder prefix inside the archive (names may start with "./")
    files: list[str] = field(default_factory=list)  # files to take out of the archive


@dataclass
class RecordedLimits:
    single_pass_max_s: float = 90.0
    chunk_s: float = 30.0
    context_s: float = 2.0
    batch: int = 1                  # windows per decode call; 1 for the sherpa rows


@dataclass
class ModelSpec:
    id: str                         # the id the operator asked for (MODEL)
    row_id: str                     # the registry row that supplies the files
    label: str                      # row "short" name, e.g. "Parakeet v2"
    engine: str                     # key into engines.ENGINES, e.g. "sherpa-transducer"
    variant: str                    # e.g. "int8"
    files: list[FileSpec]           # files the engine reads from model_dir (after any transform); roles = FileSpec.arg
    source_files: list[FileSpec] = field(default_factory=list)  # inputs of a transform (e.g. Phonon webgpu files)
    archive: Optional[ArchiveSpec] = None
    hf_repo: Optional[str] = None
    hf_revision: Optional[str] = None
    transform: Optional[str] = None  # e.g. "split-decoder-joint" (Phonon)
    model_type: Optional[str] = None  # sherpa from_transducer model_type, e.g. "nemo_transducer"
    limits: RecordedLimits = field(default_factory=RecordedLimits)
    language: str = "en"
    group: str = "gpu"
    registry_wer: Optional[float] = None  # row evidence.wer when present (the bar for tests)
    model_dir: Optional[Path] = None  # set by fetch.ensure_model; engines read files from here

    def file_for_arg(self, arg: str) -> Optional[FileSpec]:
        for f in self.files:
            if f.arg == arg:
                return f
        return None


# ---------- engine state (health) ----------
class EngineState:
    """Thread-safe holder for what /health reports."""

    STATES = ("downloading", "loading", "loaded", "failed")

    def __init__(self, model_id: str = "", variant: str = "", provider: str = ""):
        self._lock = threading.Lock()
        self._d = {"state": "loading", "model_id": model_id, "variant": variant,
                   "provider": provider, "error": None}

    def set(self, state: str | None = None, **kw) -> None:
        with self._lock:
            if state is not None:
                if state not in self.STATES:
                    raise ValueError(f"bad engine state {state!r}")
                self._d["state"] = state
            self._d.update(kw)

    def snapshot(self) -> dict:
        with self._lock:
            return dict(self._d)


# ---------- engine seam ----------
@runtime_checkable
class Engine(Protocol):
    def load(self, spec: ModelSpec, provider: str, threads: int) -> None:
        """Files are already verified on disk under spec.model_dir."""

    def decode(self, pcm: np.ndarray, words: bool) -> DecodeResult:
        """pcm: 16 kHz mono float32, one window."""

    def decode_batch(self, wins: list[np.ndarray], words: bool) -> Optional[list[DecodeResult]]:
        """None = this engine has no batch route."""

    def info(self) -> dict:
        """Provider really used, load time in ms."""


StopCheck = Callable[[], bool]
