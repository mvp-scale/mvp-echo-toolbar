import hashlib
import io
import json
import os
import tarfile

import pytest

from echo_server import fetch
from echo_server.config import Config
from echo_server.types import ArchiveSpec, EngineState, FileSpec, ModelError, ModelSpec


class FakeResp:
    def __init__(self, data, status=200):
        self.buf, self.status = io.BytesIO(data), status

    def read(self, n):
        return self.buf.read(n)

    def close(self):
        pass


class FakeWeb:
    """A fake opener: url -> bytes. Records calls; can fail the first N times; honours Range."""

    def __init__(self, files, fail_first=0):
        self.files, self.calls, self.fail = files, [], fail_first

    def __call__(self, url, headers):
        self.calls.append((url, dict(headers)))
        if self.fail > 0:
            self.fail -= 1
            raise OSError("connection reset")
        data = self.files[url]
        rng = headers.get("Range")
        if rng:
            start = int(rng.split("=")[1].split("-")[0])
            return FakeResp(data[start:], 206)
        return FakeResp(data)


def sha(b):
    return hashlib.sha256(b).hexdigest()


def cfg(tmp_path, **env):
    return Config.from_env({"MODEL_DIR": str(tmp_path / "models"), "REGISTRY_PATH": "x", **env})


def make_tar(members: dict, prefix="./root"):
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w:bz2") as tf:
        for name, data in members.items():
            ti = tarfile.TarInfo(f"{prefix}/{name}")
            ti.size = len(data)
            tf.addfile(ti, io.BytesIO(data))
    return buf.getvalue()


def archive_spec(blob, files, root="root"):
    return ModelSpec(id="m", row_id="m", label="m", engine="sherpa-transducer", variant="int8",
                     files=[FileSpec(n, len(d), sha(d), arg=a) for n, d, a in files],
                     archive=ArchiveSpec("http://x/a.tar.bz2", len(blob), sha(blob), root=root, files=[n for n, _, _ in files]))


MODEL_FILES = [("model.onnx", b"weights" * 100, "--encoder"), ("tokens.txt", b"a\nb\n", "--tokens")]


def test_archive_with_dot_slash_names_extracts_only_listed_files_and_stamps(tmp_path):
    blob = make_tar({"model.onnx": MODEL_FILES[0][1], "tokens.txt": MODEL_FILES[1][1], "test_wavs/0.wav": b"junk"})
    spec, c = archive_spec(blob, MODEL_FILES), cfg(tmp_path)
    web = FakeWeb({"http://x/a.tar.bz2": blob})
    st = EngineState()
    d = fetch.ensure_model(spec, c, st, opener=web)
    assert sorted(p.name for p in d.iterdir()) == [".ok.json", "model.onnx", "tokens.txt"]   # archive and extras gone
    assert spec.model_dir == d and (d / "tokens.txt").read_bytes() == b"a\nb\n"
    assert st.snapshot()["state"] == "downloading"
    # second start trusts the stamp: no network at all
    web2 = FakeWeb({})
    assert fetch.ensure_model(archive_spec(blob, MODEL_FILES), c, opener=web2) == d and web2.calls == []


def test_bad_archive_checksum_is_refused_and_nothing_is_left(tmp_path):
    blob = make_tar({"model.onnx": b"x", "tokens.txt": b"y"})
    spec = archive_spec(blob, [("model.onnx", b"x", "--encoder"), ("tokens.txt", b"y", "--tokens")])
    spec.archive.sha256 = "0" * 64
    with pytest.raises(ModelError, match="failed its checksum"):
        fetch.ensure_model(spec, cfg(tmp_path), opener=FakeWeb({"http://x/a.tar.bz2": blob}))
    d = tmp_path / "models" / "m"
    assert not (d / ".ok.json").exists() and not (d / "model.onnx").exists() and not (d / ".tmp").exists()


def test_extracted_file_with_wrong_hash_is_refused(tmp_path):
    blob = make_tar({"model.onnx": b"tampered", "tokens.txt": b"y"})
    spec = archive_spec(blob, [("model.onnx", b"x" * 8, "--encoder"), ("tokens.txt", b"y", "--tokens")])
    with pytest.raises(ModelError, match="model.onnx"):
        fetch.ensure_model(spec, cfg(tmp_path), opener=FakeWeb({"http://x/a.tar.bz2": blob}))
    assert not (tmp_path / "models" / "m" / "model.onnx").exists()


def test_missing_file_in_archive_is_plain_english(tmp_path):
    blob = make_tar({"tokens.txt": b"y"})
    spec = archive_spec(blob, [("model.onnx", b"x", "--encoder"), ("tokens.txt", b"y", "--tokens")])
    with pytest.raises(ModelError, match="does not contain model.onnx"):
        fetch.ensure_model(spec, cfg(tmp_path), opener=FakeWeb({"http://x/a.tar.bz2": blob}))


def hf_spec(files):
    return ModelSpec(id="h", row_id="h", label="h", engine="sherpa-transducer", variant="int8",
                     files=[FileSpec(n, len(d), sha(d), arg=a, sidecar_of=s, url=f"http://hf/{n}") for n, d, a, s in files])


def test_hf_files_with_sidecar_land_side_by_side_with_token_and_retry(tmp_path):
    enc, side, tok = b"E" * 50, b"S" * 5000, b"t"
    spec = hf_spec([("enc.onnx", enc, "--encoder", None), ("enc.onnx.data", side, None, "enc.onnx"), ("vocab.txt", tok, "--tokens", None)])
    web = FakeWeb({"http://hf/enc.onnx": enc, "http://hf/enc.onnx.data": side, "http://hf/vocab.txt": tok}, fail_first=1)
    c = cfg(tmp_path, HF_TOKEN="")
    fetch.time.sleep = lambda s: None
    d = fetch.ensure_model(spec, c, opener=web)
    assert (d / "enc.onnx.data").read_bytes() == side and (d / "enc.onnx").exists()
    assert len(web.calls) == 4   # one retry
    assert not list(d.glob("*.part"))


def test_hf_token_sent_only_to_huggingface(tmp_path):
    c = cfg(tmp_path, HF_TOKEN="tok123")
    assert fetch._headers_for("https://huggingface.co/a/b", c) == {"Authorization": "Bearer tok123"}
    assert fetch._headers_for("https://github.com/a/b", c) == {}


def test_partial_download_is_resumed_and_verified(tmp_path):
    data = os.urandom(3000)
    dest = tmp_path / "f.bin.part"
    dest.write_bytes(data[:1000])
    web = FakeWeb({"http://hf/f.bin": data})
    fetch.download("http://hf/f.bin", dest, len(data), sha(data), cfg(tmp_path), web)
    assert dest.read_bytes() == data and web.calls[0][1]["Range"] == "bytes=1000-"


def test_body_cut_short_is_retried_with_range_and_verified(tmp_path, monkeypatch):
    monkeypatch.setattr(fetch.time, "sleep", lambda s: None)
    data = os.urandom(3000)
    web = FakeWeb({"http://hf/f.bin": data})

    def cut_once(url, headers):
        resp = web(url, headers)
        return FakeResp(data[:1000]) if len(web.calls) == 1 else resp

    dest = tmp_path / "f.bin.part"
    fetch.download("http://hf/f.bin", dest, len(data), sha(data), cfg(tmp_path), cut_once)
    assert dest.read_bytes() == data and len(web.calls) == 2
    assert web.calls[1][1]["Range"] == "bytes=1000-"


def test_full_size_partial_is_fetched_again_without_range(tmp_path):
    data = os.urandom(3000)
    dest = tmp_path / "f.bin.part"
    dest.write_bytes(data)
    web = FakeWeb({"http://hf/f.bin": data})
    fetch.download("http://hf/f.bin", dest, len(data), sha(data), cfg(tmp_path), web)
    assert "Range" not in web.calls[0][1] and dest.read_bytes() == data


def test_wrong_size_refused(tmp_path):
    with pytest.raises(ModelError, match="wrong size"):
        fetch.download("http://hf/f", tmp_path / "f.part", 10, None, cfg(tmp_path), FakeWeb({"http://hf/f": b"longer than ten bytes"}))


def test_stamp_invalidated_when_file_changes_size_or_spec_changes(tmp_path):
    blob = make_tar({"model.onnx": MODEL_FILES[0][1], "tokens.txt": MODEL_FILES[1][1]})
    c = cfg(tmp_path)
    d = fetch.ensure_model(archive_spec(blob, MODEL_FILES), c, opener=FakeWeb({"http://x/a.tar.bz2": blob}))
    (d / "tokens.txt").write_bytes(b"cut")
    assert not fetch._stamp_ok(archive_spec(blob, MODEL_FILES), d)
    # re-fetch repairs it
    d = fetch.ensure_model(archive_spec(blob, MODEL_FILES), c, opener=FakeWeb({"http://x/a.tar.bz2": blob}))
    assert (d / "tokens.txt").read_bytes() == b"a\nb\n"


def test_transform_runs_on_downloaded_sources_and_cleans_up(tmp_path, monkeypatch):
    src_a, src_b = b"A" * 100, b"B" * 20
    spec = ModelSpec(id="t", row_id="t", label="t", engine="sherpa-transducer", variant="fp32", transform="fake",
                     source_files=[FileSpec("a.src", 100, sha(src_a), url="http://hf/a.src"), FileSpec("b.src", 20, sha(src_b), url="http://hf/b.src")],
                     files=[FileSpec("out1", arg="--encoder"), FileSpec("tokens.txt", 4, sha(b"tok\n"), arg="--tokens")])

    def fake(src, out):
        assert sorted(p.name for p in src.iterdir()) == ["a.src", "b.src"]
        (out / "out1").write_bytes(b"1")
        (out / "tokens.txt").write_bytes(b"tok\n")

    monkeypatch.setitem(fetch.TRANSFORMS, "fake", fake)
    d = fetch.ensure_model(spec, cfg(tmp_path), opener=FakeWeb({"http://hf/a.src": src_a, "http://hf/b.src": src_b}))
    assert sorted(p.name for p in d.iterdir()) == [".ok.json", "out1", "tokens.txt"]
    assert json.loads((d / ".ok.json").read_text())["sizes"]["out1"] == 1


# ---------- Phonon conversion (tools/split_decoder_joint.py) ----------
DJ_REAL = os.path.join(os.path.dirname(__file__), "..", ".cache", "probe", "phonon", "decoder_joint-model.onnx")


@pytest.mark.real
@pytest.mark.skipif(not os.path.exists(DJ_REAL), reason="needs the public decoder_joint-model.onnx in .cache/probe/phonon")
def test_split_makes_sherpa_layout_and_keeps_encoder_data_by_rename(tmp_path):
    import numpy as np
    import onnx
    from onnx.reference import ReferenceEvaluator
    from onnx import TensorProto, helper, numpy_helper
    from tools.split_decoder_joint import split

    src, out = tmp_path / "src", tmp_path / "out"
    src.mkdir()
    shutil_copy = __import__("shutil").copy
    shutil_copy(DJ_REAL, src / "decoder_joint-model.onnx")
    (src / "vocab.txt").write_text("\n".join(f"t{i} {i}" for i in range(8193)) + "\n")
    # tiny encoder whose weight lives in an external .data file, like the 2.4 GB real one
    w = numpy_helper.from_array(np.ones((4, 4), np.float32), "w")
    g = helper.make_graph([helper.make_node("MatMul", ["x", "w"], ["y"])], "enc",
                          [helper.make_tensor_value_info("x", TensorProto.FLOAT, [1, 4])],
                          [helper.make_tensor_value_info("y", TensorProto.FLOAT, [1, 4])], [w])
    onnx.save(helper.make_model(g), str(src / "encoder-model.onnx"), save_as_external_data=True,
              all_tensors_to_one_file=True, location="encoder-model.onnx.data", size_threshold=0)
    split(str(src), str(out))
    assert sorted(p.name for p in out.iterdir()) == ["decoder.onnx", "encoder-model.onnx.data", "encoder.onnx", "joiner.onnx", "tokens.txt"]
    assert not (src / "encoder-model.onnx.data").exists()          # moved, not copied
    enc = onnx.load(str(out / "encoder.onnx"), load_external_data=False)
    meta = {m.key: m.value for m in enc.metadata_props}
    assert "tdt" in meta["url"]   # sherpa decides "duration model" from this word; without it Phonon aborts at load
    assert meta["vocab_size"] == "8192" and meta["feat_dim"] == "128" and meta["pred_hidden"] == "640"
    # the converted encoder still runs (its weights are found beside it)
    onnx.checker.check_model(str(out / "encoder.onnx"))   # resolves the weights beside it
    y = ReferenceEvaluator(onnx.load(str(out / "encoder.onnx"))).run(None, {"x": np.ones((1, 4), np.float32)})[0]
    assert y.tolist() == [[4.0, 4.0, 4.0, 4.0]]
    # decoder and joiner have sherpa's shapes: decoder_out [N,640,U]; joiner gives [.., 8198] scores
    dec = ReferenceEvaluator(onnx.load(str(out / "decoder.onnx")))
    d_out = dec.run(None, {"targets": np.array([[8192]], np.int32), "target_length": np.array([1], np.int32),
                           "input_states_1": np.zeros((2, 1, 640), np.float32), "input_states_2": np.zeros((2, 1, 640), np.float32)})
    assert d_out[0].shape == (1, 640, 1)
    jo = ReferenceEvaluator(onnx.load(str(out / "joiner.onnx")))
    scores = jo.run(None, {"encoder_outputs": np.zeros((1, 1024, 1), np.float32), "decoder_outputs": d_out[0]})[0]
    assert scores.shape[-1] == 8198
