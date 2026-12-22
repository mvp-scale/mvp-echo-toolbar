"""The engine seam. One entry per `loader` value in the registry; engines are imported lazily,
so only the chosen engine's module (and its ONNX Runtime) is ever loaded in a process."""
from __future__ import annotations

import importlib

from ..types import Engine, ModelSpec, UnsupportedEngineError

ENGINES: dict[str, str] = {
    "sherpa-transducer": "echo_server.engines.sherpa:Transducer",
    "sherpa-nemo-ctc": "echo_server.engines.sherpa:NemoCtc",
}

# Registry loaders with no server engine yet (research/NON-SHERPA-GPU.md). Each plugs in as one
# ENGINES entry above plus one module; nothing else changes.
NOT_YET_SUPPORTED = (
    "cactus", "cohere", "cohere-ort", "fluid-mini", "fluid-mini-ort",
    "nemotron-stream", "parakeet-js", "whistle-js",
)


def create_engine(spec: ModelSpec) -> Engine:
    target = ENGINES.get(spec.engine)
    if target is None:
        if spec.engine in NOT_YET_SUPPORTED:
            raise UnsupportedEngineError(
                f"{spec.label or spec.id} needs the {spec.engine} engine, which is not built yet; "
                "see research/NON-SHERPA-GPU.md")
        raise UnsupportedEngineError(
            f"{spec.label or spec.id} names an unknown engine {spec.engine!r}; "
            f"known engines: {', '.join(sorted(ENGINES))}")
    module, _, cls = target.partition(":")
    return getattr(importlib.import_module(module), cls)()
