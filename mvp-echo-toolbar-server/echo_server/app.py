"""HTTP routes for the toolbar's RemoteAdapter. One model per process, one decode at a time."""
from __future__ import annotations

import asyncio
import collections
import contextlib
import logging
import os
import tempfile
import threading
import time
from concurrent.futures import Future
from typing import Callable, Optional

from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse, PlainTextResponse

from .auth import AuthMiddleware, KeyStore
from .config import Config
from .types import (AudioDecodeError, Engine, EngineState, ModelSpec, ModelError,
                    RecordedLimits, SAMPLE_RATE)

# Module-level names so tests can monkeypatch them (lane B provides the real ones).
try:
    from .audio import decode_audio_file
except ImportError:  # pragma: no cover - lane B not in place yet
    decode_audio_file = None  # type: ignore
try:
    from .longaudio import transcribe_long
except ImportError:  # pragma: no cover
    transcribe_long = None  # type: ignore

log = logging.getLogger("echo_server")

RETRY_AFTER = "5"
LoaderFn = Callable[[Config, EngineState], "tuple[Engine, ModelSpec]"]


# ---------- the single decode worker ----------
class Job:
    def __init__(self, run: Callable[["Job"], object]):
        self.run = run
        self.cancelled = threading.Event()
        self.future: Future = Future()
        self.cleanup: Optional[Callable[[], None]] = None  # runs when the job is skipped, not decoded


class DecodeQueue:
    """One worker thread, FIFO. At most `queue_max` jobs wait behind the one running."""

    def __init__(self, queue_max: int):
        self.queue_max = queue_max
        self._dq: collections.deque[Job] = collections.deque()
        self._cv = threading.Condition()
        self._busy = False
        self._closed = False
        self._t = threading.Thread(target=self._loop, name="decode-worker", daemon=True)
        self._t.start()

    def submit(self, job: Job) -> bool:
        with self._cv:
            if len(self._dq) + (1 if self._busy else 0) > self.queue_max:
                return False
            self._dq.append(job)
            self._cv.notify()
            return True

    def close(self) -> None:
        with self._cv:
            self._closed = True
            self._cv.notify_all()

    def _loop(self) -> None:
        while True:
            with self._cv:
                while not self._dq and not self._closed:
                    self._cv.wait()
                if self._closed and not self._dq:
                    return
                job = self._dq.popleft()
                self._busy = True
            try:
                if job.cancelled.is_set():
                    if job.cleanup:
                        job.cleanup()                 # the upload is never decoded, so remove it here
                    job.future.set_result(None)       # client gone: skip, do not decode
                else:
                    job.future.set_result(job.run(job))
            except BaseException as e:  # noqa: BLE001 - handed to the request
                job.future.set_exception(e)
            finally:
                with self._cv:
                    self._busy = False


# ---------- model loading ----------
def _default_loader(cfg: Config, state: EngineState):
    """resolve -> fetch/verify -> create engine. (engine.load is done by the caller.)"""
    from . import engines, fetch, registry
    spec = registry.resolve(cfg)
    state.set(model_id=spec.id, variant=spec.variant)
    fetch.ensure_model(spec, cfg, state)
    return engines.create_engine(spec), spec


def _load_model(app: FastAPI, cfg: Config, state: EngineState, loader: LoaderFn) -> None:
    try:
        engine, spec = loader(cfg, state)
    except Exception as e:
        log.error("model could not be prepared: %s", e)
        state.set("failed", error=str(e))
        return
    app.state.spec = spec
    state.set(model_id=spec.id, variant=spec.variant)

    def attempt(provider: str) -> Optional[str]:
        state.set("loading", provider=provider)
        t0 = time.monotonic()
        try:
            engine.load(spec, provider, cfg.num_threads)
        except Exception as e:
            return f"load on {provider} failed: {e}"
        used = (engine.info() or {}).get("provider", provider)
        if provider == "cuda" and used != "cuda":
            return f"asked for cuda but the engine is running on {used}"
        state.set("loaded", provider=used, error=None, detail=None, load_ms=int((time.monotonic() - t0) * 1000))
        return None

    problem = attempt(cfg.provider)
    if problem is None:
        app.state.engine = engine
        log.info("model %s is loaded on %s", spec.id, state.snapshot()["provider"])
        return
    if cfg.provider == "cuda" and cfg.allow_cpu_fallback:
        log.warning("%s. ALLOW_CPU_FALLBACK is on, so loading on cpu instead. This will be slow.", problem)
        problem2 = attempt("cpu")
        if problem2 is None:
            state.set(note="running on cpu because cuda was not available")
            app.state.engine = engine
            return
        problem = problem2
    elif cfg.provider == "cuda":
        log.error("REFUSING TO RUN: %s. Set ALLOW_CPU_FALLBACK=1 to allow a slow cpu run.", problem)
        state.set("failed", error=problem)
        app.state.refused = True
        cb = getattr(app.state, "on_refuse", None)
        if cb:
            cb()
        return
    log.error("model could not be loaded: %s", problem)
    state.set("failed", error=problem)


# ---------- app ----------
def create_app(cfg: Config, *, engine: Optional[Engine] = None, spec: Optional[ModelSpec] = None,
               state: Optional[EngineState] = None, loader: Optional[LoaderFn] = None) -> FastAPI:
    state = state or EngineState(model_id=cfg.model, variant=cfg.variant or "", provider=cfg.provider)
    run_loader = loader or _default_loader

    @contextlib.asynccontextmanager
    async def lifespan(_app):
        if engine is None:
            threading.Thread(target=_load_model, args=(app, cfg, state, run_loader),
                             name="model-loader", daemon=True).start()
        yield
        queue.close()

    app = FastAPI(title="MVP-Echo STT server", lifespan=lifespan)
    app.state.cfg = cfg
    app.state.engine = engine
    app.state.spec = spec
    app.state.engine_state = state
    app.state.refused = False
    app.state.on_refuse = None
    keys = KeyStore(cfg.keys_file)
    app.state.keys = keys
    queue = DecodeQueue(cfg.queue_max)
    app.state.queue = queue
    app.add_middleware(AuthMiddleware, store=keys)

    if engine is not None:
        info = (engine.info() or {}) if hasattr(engine, "info") else {}
        state.set("loaded", provider=info.get("provider", cfg.provider),
                  model_id=spec.id if spec else cfg.model, variant=spec.variant if spec else (cfg.variant or ""))

    def model_id() -> str:
        sp = app.state.spec
        return sp.id if sp else cfg.model

    @app.get("/health")
    def health():
        eng = state.snapshot()
        status = {"loaded": "ok", "failed": "degraded"}.get(eng["state"], "loading")
        return {"status": status, "engine": eng}

    @app.get("/v1/models")
    def models():
        sp = app.state.spec
        if sp is None:   # nothing to name yet: the toolbar asks again
            return {"object": "list", "data": []}
        # The toolbar routes by id prefix: "local-" and "webgpu-" mean the user's own PC, so never send those.
        return {"object": "list", "data": [{"id": "server-" + sp.id.removeprefix("local-"), "label": sp.label,
                                            "group": sp.group, "active": True}]}

    def not_ready():
        snap = state.snapshot()
        if snap["state"] == "failed":
            return JSONResponse({"error": f"model failed to load: {snap.get('error')}"}, status_code=503,
                                headers={"Retry-After": RETRY_AFTER})
        return JSONResponse({"error": f"model is {snap['state']}, try again shortly"}, status_code=503,
                            headers={"Retry-After": RETRY_AFTER})

    @app.post("/v1/audio/transcriptions")
    async def transcribe(request: Request):
        eng = app.state.engine
        if eng is None or state.snapshot()["state"] != "loaded":
            return not_ready()
        if int(request.headers.get("content-length") or 0) > cfg.max_upload_mb << 20:
            return JSONResponse({"error": f"the upload is larger than the {cfg.max_upload_mb} MB limit"},
                                status_code=413)
        form = await request.form()
        upload = form.get("file")
        if upload is None or not hasattr(upload, "read"):
            return JSONResponse({"error": "multipart field 'file' is required"}, status_code=400)
        fmt = str(form.get("response_format") or "json")
        if fmt not in ("json", "verbose_json", "text"):
            return JSONResponse({"error": f"response_format {fmt!r} is not supported"}, status_code=400)
        language = str(form.get("language") or (app.state.spec.language if app.state.spec else "en"))
        key_name = request.scope.get("state", {}).get("key_name")

        fd, path = tempfile.mkstemp(prefix="echo-", suffix=".audio")
        try:
            with os.fdopen(fd, "wb") as out:
                while chunk := await upload.read(1 << 20):
                    out.write(chunk)
        except BaseException:
            _rm(path)
            raise

        limits = app.state.spec.limits if app.state.spec else RecordedLimits()

        def run(job: Job):
            try:
                t0 = time.monotonic()
                pcm = decode_audio_file(path, max_seconds=cfg.max_audio_s)
                res = transcribe_long(eng, pcm, limits, should_stop=job.cancelled.is_set)
                ms = int((time.monotonic() - t0) * 1000)
                log.info("transcribed: key=%s audio=%s s, decode=%d ms", key_name or "none",
                         _round(len(pcm) / SAMPLE_RATE), ms)
                return res
            finally:
                _rm(path)

        job = Job(run)
        job.cleanup = lambda: _rm(path)
        if not queue.submit(job):
            _rm(path)
            return JSONResponse({"error": "server is busy, try again shortly"}, status_code=503,
                                headers={"Retry-After": RETRY_AFTER})

        async def watch():
            while True:
                await asyncio.sleep(0.2)
                if await request.is_disconnected():
                    job.cancelled.set()
                    return

        watcher = asyncio.create_task(watch())
        try:
            res = await asyncio.wrap_future(job.future)
        except AudioDecodeError as e:
            return JSONResponse({"error": str(e)}, status_code=400)
        except Exception as e:  # engine fault
            if job.cancelled.is_set():  # the client hung up mid-decode: not a fault
                log.info("client went away, decoding stopped: key=%s", key_name or "none")
                return PlainTextResponse("", status_code=499)
            log.exception("decode failed")
            return JSONResponse({"error": f"engine error: {e}"}, status_code=500)
        finally:
            watcher.cancel()
        if res is None:  # skipped: the client is gone
            return PlainTextResponse("", status_code=499)
        if fmt == "text":
            return PlainTextResponse(res.text)
        if fmt == "json":
            return {"text": res.text}
        return {"text": res.text, "language": language, "duration": res.duration, "model": model_id()}

    return app


def _rm(path: str) -> None:
    try:
        os.unlink(path)
    except FileNotFoundError:
        pass


def _round(x: float) -> float:
    return round(x, 1)
