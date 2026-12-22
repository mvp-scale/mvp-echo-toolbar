"""Server settings, read once from the environment at start."""
from __future__ import annotations

import json
import os
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Mapping, Optional

from .types import ModelError

_PKG_ROOT = Path(__file__).resolve().parent.parent          # mvp-echo-toolbar-server/
_REPO_ROOT = _PKG_ROOT.parent
_DEV_REGISTRY = _REPO_ROOT / "mvp-echo-toolbar" / "app" / "stt" / "model-registry.json"
_DEV_OVERLAY = _PKG_ROOT / "server-models.json"

PROVIDERS = ("cpu", "cuda")


def _abs(p: str) -> str:
    return str(Path(p).expanduser().resolve())


def _truthy(v: str | None) -> bool:
    return (v or "").strip().lower() in ("1", "true", "yes", "on")


def _int(env: Mapping[str, str], name: str, default: int, lo: int = 1) -> int:
    raw = env.get(name)
    if raw is None or raw.strip() == "":
        return default
    try:
        n = int(raw)
    except ValueError:
        raise ModelError(f"{name} must be a whole number, got {raw!r}") from None
    if n < lo:
        raise ModelError(f"{name} must be at least {lo}, got {n}")
    return n


@dataclass
class Config:
    model: str = "local-parakeet-v2"
    variant: Optional[str] = None
    provider: str = "cuda"
    allow_cpu_fallback: bool = False
    num_threads: int = 4
    model_dir: str = "/models"
    registry_path: str = "/app/model-registry.json"
    overlay_path: str = str(_DEV_OVERLAY)
    keys_file: str = "/keys/api-keys.json"
    queue_max: int = 8
    max_upload_mb: int = 200
    max_audio_s: int = 1800              # the toolbar stops recording at 600 s
    port: int = 8000
    host: str = "0.0.0.0"
    hf_token: str = ""
    log_level: str = "info"

    @classmethod
    def from_env(cls, env: Mapping[str, str] | None = None) -> "Config":
        e = os.environ if env is None else env
        d = cls()
        provider = (e.get("PROVIDER") or d.provider).strip().lower()
        if provider not in PROVIDERS:
            raise ModelError(f"PROVIDER must be one of {', '.join(PROVIDERS)}, got {provider!r}")
        registry = e.get("REGISTRY_PATH") or d.registry_path
        # dev convenience: with no REGISTRY_PATH and no /app copy, use the toolbar's file in the repo
        if not e.get("REGISTRY_PATH") and not Path(registry).exists() and _DEV_REGISTRY.exists():
            registry = str(_DEV_REGISTRY)
        return cls(
            model=(e.get("MODEL") or d.model).strip(),
            variant=(e.get("VARIANT") or "").strip() or None,
            provider=provider,
            allow_cpu_fallback=_truthy(e.get("ALLOW_CPU_FALLBACK")),
            num_threads=_int(e, "NUM_THREADS", d.num_threads),
            model_dir=_abs(e.get("MODEL_DIR") or d.model_dir),   # absolute: the engine changes folder while loading
            registry_path=_abs(registry),
            overlay_path=_abs(e.get("OVERLAY_PATH") or d.overlay_path),
            keys_file=_abs(e.get("KEYS_FILE") or d.keys_file),
            queue_max=_int(e, "QUEUE_MAX", d.queue_max, lo=0),
            max_upload_mb=_int(e, "MAX_UPLOAD_MB", d.max_upload_mb),
            max_audio_s=_int(e, "MAX_AUDIO_S", d.max_audio_s),
            port=_int(e, "PORT", d.port),
            host=e.get("HOST") or d.host,
            hf_token=e.get("HF_TOKEN") or "",
            log_level=(e.get("LOG_LEVEL") or d.log_level).lower(),
        )

    def public_dict(self) -> dict:
        """Safe to print: the token is shown only as set or not set."""
        d = asdict(self)
        d["hf_token"] = "set" if self.hf_token else "not set"
        return d

    def to_json(self) -> str:
        return json.dumps(self.public_dict(), indent=2)
