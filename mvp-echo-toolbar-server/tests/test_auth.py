import json
import os
import time

import pytest
from fastapi.testclient import TestClient

from echo_server import app as app_mod
from echo_server.auth import KeyStore
from echo_server.config import Config
from echo_server.types import DecodeResult, LongResult, ModelSpec


class FakeEngine:
    def load(self, spec, provider, threads): pass
    def decode(self, pcm, words): return DecodeResult("hi")
    def decode_batch(self, wins, words): return None
    def info(self): return {"provider": "cpu"}


def make(tmp_path, keys_text=None):
    kf = tmp_path / "api-keys.json"
    if keys_text is not None:
        kf.write_text(keys_text)
    cfg = Config.from_env({"KEYS_FILE": str(kf), "PROVIDER": "cpu"})
    spec = ModelSpec(id="m", row_id="m", label="M", engine="x", variant="int8", files=[])
    return TestClient(app_mod.create_app(cfg, engine=FakeEngine(), spec=spec)), kf


GOOD = json.dumps({"keys": [{"key": "k-good", "name": "lab", "active": True},
                            {"key": "k-off", "name": "old", "active": False}]})


def test_no_file_is_open(tmp_path, caplog):
    caplog.set_level("WARNING")
    c, _ = make(tmp_path)
    assert c.get("/v1/models").status_code == 200
    assert "keys: OFF" in caplog.text


def test_file_enforces_everywhere_but_health(tmp_path):
    c, _ = make(tmp_path, GOOD)
    assert c.get("/health").status_code == 200
    r = c.get("/v1/models")
    assert r.status_code == 401 and r.json() == {"error": "Invalid or missing API key"}
    assert c.get("/nope").status_code == 401
    assert c.post("/v1/models/switch").status_code == 401
    assert c.get("/v1/models", headers={"Authorization": "Bearer wrong"}).status_code == 401
    assert c.get("/v1/models", headers={"Authorization": "Bearer k-off"}).status_code == 401  # inactive
    assert c.get("/v1/models", headers={"Authorization": "Basic k-good"}).status_code == 401
    assert c.get("/v1/models", headers={"Authorization": "Bearer k-good"}).status_code == 200


@pytest.mark.parametrize("text", ["{not json", "[]", json.dumps({"keys": []}),
                                  json.dumps({"keys": [{"key": "a", "name": "x", "active": False}]})])
def test_broken_file_is_closed_not_open(tmp_path, text, caplog):
    c, _ = make(tmp_path, text)
    assert c.get("/v1/models", headers={"Authorization": "Bearer a"}).status_code == 401
    assert c.get("/health").status_code == 200
    assert "keys: CLOSED" in caplog.text


def test_unreadable_file_is_closed(tmp_path):
    if os.geteuid() == 0:
        pytest.skip("root can read anything")
    c, kf = make(tmp_path, GOOD)
    kf.chmod(0)
    st = c.app.state.keys
    st._stamp = "unset"
    assert c.get("/v1/models", headers={"Authorization": "Bearer k-good"}).status_code == 401
    assert st.mode == "closed"


def test_reload_on_mtime_change(tmp_path):
    c, kf = make(tmp_path, GOOD)
    h = {"Authorization": "Bearer k-new"}
    assert c.get("/v1/models", headers=h).status_code == 401
    kf.write_text(json.dumps({"keys": [{"key": "k-new", "name": "n", "active": True}]}))
    os.utime(kf, (time.time() + 5, time.time() + 5))
    assert c.get("/v1/models", headers=h).status_code == 200
    assert c.get("/v1/models", headers={"Authorization": "Bearer k-good"}).status_code == 401
    kf.unlink()  # file removed -> open again
    assert c.get("/v1/models").status_code == 200


def test_key_store_names(tmp_path):
    kf = tmp_path / "k.json"
    kf.write_text(GOOD)
    s = KeyStore(str(kf))
    assert s.check("Bearer k-good") == (True, "lab")
    assert s.check(None) == (False, None)
