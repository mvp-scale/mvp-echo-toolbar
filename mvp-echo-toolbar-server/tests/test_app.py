import asyncio
import logging
import os
import socket
import threading
import time

import httpx
import numpy as np
import pytest
import uvicorn
from fastapi.testclient import TestClient

from echo_server import app as app_mod
from echo_server.config import Config
from echo_server.longaudio import Cancelled
from echo_server.types import (AudioDecodeError, DecodeResult, EngineFault, EngineState,
                               LongResult, ModelSpec)


class FakeEngine:
    def __init__(self, provider="cpu"):
        self.provider = provider
        self.loaded_with = None
    def load(self, spec, provider, threads): self.loaded_with = provider
    def decode(self, pcm, words): return DecodeResult("hello world")
    def decode_batch(self, wins, words): return None
    def info(self): return {"provider": self.provider}


SPEC = ModelSpec(id="local-fast", row_id="local-fast", label="Parakeet 110M", engine="x",
                 variant="int8", files=[])


def cfg(tmp_path, **env):
    e = {"KEYS_FILE": str(tmp_path / "none.json"), "PROVIDER": "cpu", "MODEL": "local-fast"}
    e.update(env)
    return Config.from_env(e)


@pytest.fixture(autouse=True)
def fake_audio(monkeypatch):
    seen = {"paths": []}
    def decode(path, max_seconds=None):
        seen["paths"].append(path)
        seen["max_seconds"] = max_seconds
        assert os.path.exists(path)
        return np.zeros(16000 * 3, dtype=np.float32)
    def long(engine, pcm, limits, should_stop=None):
        return LongResult(text="hello world", duration=len(pcm) / 16000)
    monkeypatch.setattr(app_mod, "decode_audio_file", decode)
    monkeypatch.setattr(app_mod, "transcribe_long", long)
    return seen


def client(tmp_path, **kw):
    return TestClient(app_mod.create_app(cfg(tmp_path), engine=FakeEngine(), spec=SPEC, **kw))


def post(c, fmt=None, **extra):
    data = {"model": "whatever", "language": "en", **extra}
    if fmt:
        data["response_format"] = fmt
    return c.post("/v1/audio/transcriptions", files={"file": ("a.wav", b"RIFFxxxx")}, data=data)


def test_no_model_is_listed_before_its_name_is_known(tmp_path):
    c = client(tmp_path)
    c.app.state.spec = None
    assert c.get("/v1/models").json() == {"object": "list", "data": []}


def test_health_models_and_switch(tmp_path):
    c = client(tmp_path)
    h = c.get("/health").json()
    assert h["status"] == "ok" and h["engine"]["state"] == "loaded"
    assert h["engine"]["model_id"] == "local-fast" and h["engine"]["provider"] == "cpu"
    m = c.get("/v1/models").json()
    assert m == {"object": "list", "data": [{"id": "server-fast", "label": "Parakeet 110M",
                                             "group": "gpu", "active": True}]}
    r = c.post("/v1/models/switch", json={"model": "x"})
    assert r.status_code == 404 and r.json() == {"detail": "Not Found"}


def test_formats(tmp_path):
    c = client(tmp_path)
    v = post(c, "verbose_json").json()
    assert v == {"text": "hello world", "language": "en", "duration": 3.0, "model": "local-fast"}
    assert post(c, "json").json() == {"text": "hello world"}
    t = post(c, "text")
    assert t.text == "hello world" and t.headers["content-type"].startswith("text/plain")
    assert post(c).json() == {"text": "hello world"}  # default json
    assert post(c, "srt").status_code == 400
    assert c.post("/v1/audio/transcriptions", data={"model": "x"}).status_code in (400, 422)


def test_temp_file_removed_on_success_and_error(tmp_path, fake_audio, monkeypatch):
    c = client(tmp_path)
    assert post(c).status_code == 200
    assert not os.path.exists(fake_audio["paths"][-1])
    def bad(path): raise AudioDecodeError("cannot read this audio")
    monkeypatch.setattr(app_mod, "decode_audio_file",
                        lambda p, max_seconds=None: (fake_audio["paths"].append(p), bad(p)))
    r = post(c)
    assert r.status_code == 400 and "cannot read" in r.json()["error"]
    assert not os.path.exists(fake_audio["paths"][-1])


def test_upload_over_the_limit_is_413(tmp_path, fake_audio):
    import glob, tempfile
    before = set(glob.glob(tempfile.gettempdir() + "/echo-*.audio"))
    c = TestClient(app_mod.create_app(cfg(tmp_path, MAX_UPLOAD_MB="1"), engine=FakeEngine(), spec=SPEC))
    r = c.post("/v1/audio/transcriptions", files={"file": ("a.wav", b"x" * (3 << 19))})
    assert r.status_code == 413 and "1 MB" in r.json()["error"]
    assert fake_audio["paths"] == []
    assert set(glob.glob(tempfile.gettempdir() + "/echo-*.audio")) == before
    assert post(c).status_code == 200


def test_decoder_gets_the_audio_limit(tmp_path, fake_audio):
    c = TestClient(app_mod.create_app(cfg(tmp_path, MAX_AUDIO_S="7"), engine=FakeEngine(), spec=SPEC))
    assert post(c).status_code == 200
    assert fake_audio["max_seconds"] == 7


def test_engine_fault_is_500_other_errors_too(tmp_path, monkeypatch):
    c = client(tmp_path)
    def boom(*a, **k): raise EngineFault("decoder died")
    monkeypatch.setattr(app_mod, "transcribe_long", boom)
    r = post(c)
    assert r.status_code == 500 and "decoder died" in r.json()["error"]


def test_loading_then_ok(tmp_path):
    gate = threading.Event()
    eng = FakeEngine()
    def loader(cfg_, state):
        state.set("downloading")
        gate.wait(10)
        return eng, SPEC
    app = app_mod.create_app(cfg(tmp_path), loader=loader)
    with TestClient(app) as c:
        h = c.get("/health").json()
        assert h["status"] == "loading" and h["engine"]["state"] == "downloading"
        r = post(c)
        assert r.status_code == 503 and r.headers["retry-after"]
        gate.set()
        for _ in range(100):
            if c.get("/health").json()["status"] == "ok":
                break
            time.sleep(0.05)
        assert c.get("/health").json()["engine"]["state"] == "loaded"
        assert post(c).status_code == 200


def test_load_failure_is_degraded(tmp_path):
    def loader(cfg_, state): raise RuntimeError("files missing")
    with TestClient(app_mod.create_app(cfg(tmp_path), loader=loader)) as c:
        for _ in range(100):
            if c.get("/health").json()["status"] == "degraded":
                break
            time.sleep(0.05)
        h = c.get("/health").json()
        assert h["status"] == "degraded" and "files missing" in h["engine"]["error"]
        assert post(c).status_code == 503


def _loader_for(eng):
    return lambda cfg_, state: (eng, SPEC)


def wait_state(c, want):
    for _ in range(100):
        s = c.get("/health").json()["engine"]["state"]
        if s == want:
            return s
        time.sleep(0.05)
    return s


def test_cuda_not_available_refuses(tmp_path):
    eng = FakeEngine(provider="cpu")  # asked cuda, engine says cpu
    app = app_mod.create_app(cfg(tmp_path, PROVIDER="cuda"), loader=_loader_for(eng))
    hit = []
    app.state.on_refuse = lambda: hit.append(1)
    with TestClient(app) as c:
        assert wait_state(c, "failed") == "failed"
        assert app.state.refused and hit == [1]
        assert "cuda" in c.get("/health").json()["engine"]["error"]


def test_cuda_load_error_refuses_unless_fallback(tmp_path):
    class Bad(FakeEngine):
        def load(self, spec, provider, threads):
            if provider == "cuda":
                raise RuntimeError("no cuda device")
            self.loaded_with = provider
    app = app_mod.create_app(cfg(tmp_path, PROVIDER="cuda"), loader=_loader_for(Bad()))
    with TestClient(app) as c:
        assert wait_state(c, "failed") == "failed" and app.state.refused
    eng = Bad()
    app = app_mod.create_app(cfg(tmp_path, PROVIDER="cuda", ALLOW_CPU_FALLBACK="1"), loader=_loader_for(eng))
    with TestClient(app) as c:
        assert wait_state(c, "loaded") == "loaded"
        h = c.get("/health").json()["engine"]
        assert h["provider"] == "cpu" and "cpu" in h["note"] and not app.state.refused
        assert eng.loaded_with == "cpu"


# ---------- real server for queue / disconnect tests ----------
@pytest.fixture
def live(tmp_path, monkeypatch):
    started = []
    def make(queue_max=1):
        app = app_mod.create_app(cfg(tmp_path, QUEUE_MAX=str(queue_max)), engine=FakeEngine(), spec=SPEC)
        s = socket.socket(); s.bind(("127.0.0.1", 0)); port = s.getsockname()[1]; s.close()
        server = uvicorn.Server(uvicorn.Config(app, host="127.0.0.1", port=port, log_level="warning"))
        t = threading.Thread(target=server.run, daemon=True); t.start()
        for _ in range(100):
            if server.started:
                break
            time.sleep(0.05)
        started.append((server, t))
        return app, f"http://127.0.0.1:{port}", port
    yield make
    for server, t in started:
        server.should_exit = True
        t.join(5)


def test_queue_full_503_and_fifo(live, monkeypatch):
    release = threading.Event()
    order = []
    def long(engine, pcm, limits, should_stop=None):
        n = len(order); order.append(n)
        if n == 0:
            release.wait(10)
        return LongResult("t%d" % n, 3.0)
    monkeypatch.setattr(app_mod, "transcribe_long", long)
    app, base, _ = live(queue_max=1)
    results = {}
    def call(i):
        with httpx.Client(timeout=15) as h:
            results[i] = h.post(base + "/v1/audio/transcriptions", files={"file": ("a.wav", b"x")},
                                data={"response_format": "json"})
    t0 = threading.Thread(target=call, args=(0,)); t0.start()
    for _ in range(100):
        if order: break
        time.sleep(0.05)
    t1 = threading.Thread(target=call, args=(1,)); t1.start()   # waits (1 slot)
    time.sleep(0.5)
    call(2)                                                       # slot taken -> 503
    assert results[2].status_code == 503 and results[2].headers["retry-after"]
    release.set(); t0.join(10); t1.join(10)
    assert results[0].json() == {"text": "t0"} and results[1].json() == {"text": "t1"}


def test_gone_client_is_skipped(live, monkeypatch):
    release = threading.Event()
    decoded = []
    def long(engine, pcm, limits, should_stop=None):
        decoded.append(1)
        if len(decoded) == 1:
            release.wait(10)
        return LongResult("t", 3.0)
    monkeypatch.setattr(app_mod, "transcribe_long", long)
    import glob, tempfile
    before = set(glob.glob(tempfile.gettempdir() + "/echo-*.audio"))
    app, base, port = live(queue_max=4)
    first = threading.Thread(target=lambda: httpx.post(base + "/v1/audio/transcriptions",
                             files={"file": ("a.wav", b"x")}, timeout=15))
    first.start()
    for _ in range(100):
        if decoded: break
        time.sleep(0.05)
    # second request: send by hand, then hang up while it waits
    body = (b"--B\r\nContent-Disposition: form-data; name=\"file\"; filename=\"a.wav\"\r\n"
            b"Content-Type: audio/wav\r\n\r\nxx\r\n--B--\r\n")
    s = socket.create_connection(("127.0.0.1", port))
    s.sendall(b"POST /v1/audio/transcriptions HTTP/1.1\r\nHost: x\r\nContent-Type: multipart/form-data; boundary=B\r\n"
              + b"Content-Length: %d\r\n\r\n" % len(body) + body)
    time.sleep(0.8)
    s.close()
    time.sleep(0.8)
    release.set(); first.join(10)
    time.sleep(0.5)
    assert len(decoded) == 1, "the request whose client left must not be decoded"
    assert set(glob.glob(tempfile.gettempdir() + "/echo-*.audio")) == before, "skipped upload left a temp file"


def test_hang_up_while_decoding_is_not_an_error(live, monkeypatch, caplog):
    decoding = threading.Event()
    def long(engine, pcm, limits, should_stop=None):
        decoding.set()
        for _ in range(200):
            if should_stop():
                raise Cancelled("the client went away; decoding stopped")
            time.sleep(0.05)
        return LongResult("t", 3.0)
    monkeypatch.setattr(app_mod, "transcribe_long", long)
    caplog.set_level(logging.INFO, logger="echo_server")
    app, base, port = live()
    body = (b"--B\r\nContent-Disposition: form-data; name=\"file\"; filename=\"a.wav\"\r\n"
            b"Content-Type: audio/wav\r\n\r\nxx\r\n--B--\r\n")
    s = socket.create_connection(("127.0.0.1", port))
    s.sendall(b"POST /v1/audio/transcriptions HTTP/1.1\r\nHost: x\r\nContent-Type: multipart/form-data; boundary=B\r\n"
              + b"Content-Length: %d\r\n\r\n" % len(body) + body)
    assert decoding.wait(10)
    s.close()
    def logged():
        return [r for r in caplog.records if r.name == "echo_server"]
    for _ in range(100):
        if logged():
            break
        time.sleep(0.05)
    assert [r.levelname for r in logged()] == ["INFO"]
    assert not [r for r in caplog.records if r.levelno >= logging.ERROR]
