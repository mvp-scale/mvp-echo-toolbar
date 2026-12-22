import json

import pytest

from echo_server.config import Config
from echo_server.registry import resolve
from echo_server.types import ModelError

from .conftest import REGISTRY

OVERLAY = REGISTRY.parent.parent.parent.parent / "mvp-echo-toolbar-server" / "server-models.json"


def cfg(model, **env):
    return Config.from_env({"MODEL": model, "REGISTRY_PATH": str(REGISTRY), "OVERLAY_PATH": str(OVERLAY), **env})


def test_v2_uses_row_archive_and_registry_facts():
    s = resolve(cfg("local-parakeet-v2"))
    assert (s.engine, s.model_type, s.variant) == ("sherpa-transducer", "nemo_transducer", "int8")
    assert s.archive and s.archive.bytes == 482440461 and s.archive.sha256.startswith("6fc4426b")
    assert s.archive.root == "sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8"
    assert {f.arg for f in s.files} == {"--encoder", "--decoder", "--joiner", "--tokens"}
    assert s.registry_wer == 0
    assert (s.limits.single_pass_max_s, s.limits.chunk_s, s.limits.context_s, s.limits.batch) == (90, 30, 2, 1)


def test_v2_fp16_comes_from_overlay_and_int8_stays_the_default():
    s = resolve(cfg("local-parakeet-v2", VARIANT="fp16"))
    name = "sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-fp16"
    assert s.archive and s.archive.url.endswith("/asr-models/%s.tar.bz2" % name) and s.archive.root == name
    assert s.archive.bytes == 1120982957 and s.archive.sha256.startswith("37f67a1a")
    assert [(f.name, f.arg) for f in s.files] == [("encoder.fp16.onnx", "--encoder"), ("decoder.fp16.onnx", "--decoder"),
                                                  ("joiner.fp16.onnx", "--joiner"), ("tokens.txt", "--tokens")]
    assert s.archive.files == [f.name for f in s.files]
    assert resolve(cfg("local-parakeet-v2")).variant == "int8"


def test_local_fast_archive_comes_from_overlay():
    s = resolve(cfg("local-fast"))
    assert s.engine == "sherpa-nemo-ctc" and s.archive.bytes == 104337827
    assert s.archive.sha256.startswith("17f945007b52ccd8")
    assert [f.name for f in s.files] == ["model.int8.onnx", "tokens.txt"] and s.files[0].sha256 is None


def test_fluid_pro_uses_pinned_hf_revision_with_sidecars():
    s = resolve(cfg("local-fluid-speech-pro"))
    assert s.archive is None and s.hf_revision.startswith("fa588e9")
    enc = next(f for f in s.files if f.name == "encoder-model.int8.onnx.data")
    assert enc.sidecar_of == "encoder-model.int8.onnx"
    assert enc.url == f"https://huggingface.co/FluidVoice-Labs/fluid-speech-pro-onnx/resolve/{s.hf_revision}/encoder-model.int8.onnx.data"
    assert s.file_for_arg("--tokens").name == "vocab.txt"


def test_phonon_is_a_transform_from_the_webgpu_files_and_alias_works():
    for name in ("local-phonon-2.5-en", "webgpu-phonon-2.5-en"):
        s = resolve(cfg(name))
        assert s.id == "local-phonon-2.5-en" and s.transform == "split-decoder-joint"
        assert s.hf_revision.startswith("81c9871")
        assert [f.name for f in s.source_files] == ["encoder-model.onnx", "encoder-model.onnx.data", "decoder_joint-model.onnx", "vocab.txt"]
        assert s.source_files[1].url.endswith("/resolve/%s/encoder-model.onnx.data" % s.hf_revision)  # parts ignored
        assert s.file_for_arg("--joiner").name == "joiner.onnx"


def test_alias_to_redux():
    assert resolve(cfg("webgpu-parakeet-redux")).id == "local-parakeet-redux"


def test_unknown_id_and_bad_variant_refused_in_plain_english():
    with pytest.raises(ModelError, match="Unknown model 'nope'"):
        resolve(cfg("nope"))
    with pytest.raises(ModelError, match="variant 'fp99' does not exist"):
        resolve(cfg("local-parakeet-v2", VARIANT="fp99"))


def test_unavailable_row_without_overlay_is_refused_with_its_reason(tmp_path):
    reg = json.loads(REGISTRY.read_text())
    ov = tmp_path / "empty.json"
    ov.write_text("{}")
    p = tmp_path / "reg.json"
    p.write_text(json.dumps(reg))
    with pytest.raises(ModelError, match="Dropped for 3.2.3"):
        resolve(Config.from_env({"MODEL": "local-phonon-2.5-en", "REGISTRY_PATH": str(p), "OVERLAY_PATH": str(ov)}))


def test_row_without_source_is_refused(tmp_path):
    reg = {"recordedDefaults": {}, "models": [{"id": "x", "loader": "sherpa-transducer", "status": "ready", "statusReason": None,
           "defaultVariant": "int8", "variants": {"int8": {"files": [{"name": "a.onnx", "bytes": 1}]}},
           "upstream": {"repo": "a/b", "revision": None}}]}
    p = tmp_path / "r.json"
    p.write_text(json.dumps(reg))
    with pytest.raises(ModelError, match="no download source"):
        resolve(Config.from_env({"MODEL": "x", "REGISTRY_PATH": str(p), "OVERLAY_PATH": str(tmp_path / "none.json")}))


def test_non_sherpa_row_resolves_with_its_loader_key():
    assert resolve(cfg("local-cohere-nano")).engine == "cohere-ort"


def test_recorded_limits_merge_over_defaults():
    s = resolve(cfg("local-fluid-speech-mini"))
    assert s.limits.single_pass_max_s == 40 and s.limits.chunk_s == 30
