"""Engine tests. Unit tests need no model. `real` tests run a downloaded model on CPU."""
import os
import numpy as np
import pytest

from echo_server.engines import ENGINES, NOT_YET_SUPPORTED, create_engine
from echo_server.engines.sherpa import NemoCtc, Transducer, words_from_result
from echo_server.types import (DecodeResult, Engine, FileSpec, ModelError, ModelSpec,
                               UnsupportedEngineError)


def spec(engine, **kw):
    return ModelSpec(id="m", row_id="m", label="Model M", engine=engine, variant="int8", files=[], **kw)


def test_registry_loaders_are_all_mapped():
    import json
    from tests.conftest import REGISTRY
    loaders = {m["loader"] for m in json.load(open(REGISTRY))["models"]}
    assert loaders <= set(ENGINES) | set(NOT_YET_SUPPORTED)


@pytest.mark.parametrize("name,cls", [("sherpa-transducer", Transducer), ("sherpa-nemo-ctc", NemoCtc)])
def test_create_sherpa_engines(name, cls):
    e = create_engine(spec(name))
    assert isinstance(e, cls) and isinstance(e, Engine)


@pytest.mark.parametrize("name", NOT_YET_SUPPORTED)
def test_other_engines_say_not_yet_supported(name):
    with pytest.raises(UnsupportedEngineError, match="not built yet"):
        create_engine(spec(name))


def test_unknown_engine_is_refused():
    with pytest.raises(UnsupportedEngineError, match="unknown engine"):
        create_engine(spec("nope"))


def test_load_without_model_dir_is_a_model_error():
    with pytest.raises(ModelError, match="fetch the model first"):
        Transducer().load(spec("sherpa-transducer"), "cpu", 1)


def test_load_missing_file_is_a_model_error(tmp_path):
    pytest.importorskip("sherpa_onnx")
    s = spec("sherpa-transducer")
    s.model_dir = tmp_path
    s.files = [FileSpec(name="encoder.onnx", arg="--encoder")]
    with pytest.raises(ModelError, match="missing"):
        Transducer().load(s, "cpu", 1)


def test_words_from_tokens():
    w = words_from_result("hello world", [" hel", "lo", " wor", "ld"], [0.0, 0.08, 0.5, 0.58])
    assert [x.text for x in w] == ["hello", "world"]
    assert w[0].start_time == 0.0 and w[0].end_time <= 0.5 and w[1].end_time > w[1].start_time


def test_words_none_when_lengths_differ_or_empty():
    assert words_from_result("a", [" a"], []) is None
    assert words_from_result("", [], []) is None


def test_words_first_token_without_space_still_starts_a_word():
    w = words_from_result("hi", ["hi"], [0.2])
    assert [x.text for x in w] == ["hi"]


def test_unk_is_removed_from_text_and_words():
    from types import SimpleNamespace
    result = SimpleNamespace(
        text=" a<unk> <unk>b c<unk>d <unk> e<unk>",
        tokens=[" a", "<unk>", " ", "<unk>", "b", " c", "<unk>", "d", " ", "<unk>", " e", "<unk>"],
        timestamps=[0.0, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1.0, 1.1])
    e = Transducer()
    e._rec = SimpleNamespace(
        create_stream=lambda: SimpleNamespace(result=result, accept_waveform=lambda rate, pcm: None),
        decode_stream=lambda s: None)
    r = e.decode(np.zeros(16000, dtype=np.float32), True)
    assert r.text == "a b cd e"
    assert [w.text for w in r.words] == ["a", "b", "cd", "e"]
    assert [w.start_time for w in r.words] == [0.0, 0.4, 0.5, 1.0]
    assert [w.end_time for w in r.words] == pytest.approx([0.08, 0.48, 0.78, 1.08])


def test_unloaded_engine_decode_is_an_engine_fault():
    from echo_server.types import EngineFault
    with pytest.raises(EngineFault):
        Transducer().decode(np.zeros(16000, dtype=np.float32), False)


# ------------------------------------------------------------------ real models (CPU)
import re
import time

from echo_server.audio import decode_audio_file
from echo_server.config import Config
from echo_server.longaudio import transcribe_long
from tests.conftest import MODEL_CACHE, REF_TXT, REF_WAV

SHERPA_FIVE = ["local-parakeet-v2", "local-parakeet-redux", "local-fluid-speech-pro",
               "local-phonon-2.5-en", "local-fast"]


def wer(ref: str, hyp: str) -> float:
    norm = lambda s: re.sub(r"[^\w\s']", " ", s.lower()).split()
    r, h = norm(ref), norm(hyp)
    d = list(range(len(h) + 1))
    for i in range(1, len(r) + 1):
        prev, d[0] = d[0], i
        for j in range(1, len(h) + 1):
            cur = d[j]
            d[j] = min(d[j] + 1, d[j - 1] + 1, prev + (r[i - 1] != h[j - 1]))
            prev = cur
    return d[len(h)] / max(1, len(r))


def load_real(model_id: str, provider: str = "cpu"):
    """Resolve + load through lane A's modules; skip when the model is not on disk yet."""
    if not (MODEL_CACHE / model_id / ".ok.json").exists():
        pytest.skip(f"{model_id} is not downloaded under {MODEL_CACHE}")
    from echo_server import fetch, registry
    cfg = Config.from_env({"MODEL": model_id, "PROVIDER": provider, "MODEL_DIR": str(MODEL_CACHE),
                           "NUM_THREADS": str(min(8, os.cpu_count() or 4))})
    sp = registry.resolve(cfg)
    fetch.ensure_model(sp, cfg)   # stamp already there: no network, no re-hash
    eng = create_engine(sp)
    eng.load(sp, provider, cfg.num_threads)
    return sp, eng


@pytest.mark.real
@pytest.mark.parametrize("model_id", SHERPA_FIVE)
def test_ref_wav_wer_zero_on_cpu(model_id):
    sp, eng = load_real(model_id)
    pcm = decode_audio_file(REF_WAV)
    out = transcribe_long(eng, pcm, sp.limits)
    ref = REF_TXT.read_text()
    print(f"{model_id}: {out.text!r}")
    assert wer(ref, out.text) == 0, out.text
    assert eng.info()["provider"] == "cpu"


@pytest.mark.real
@pytest.mark.parametrize("model_id", ["local-fast", "local-parakeet-v2"])
def test_words_come_back_with_times(model_id):
    sp, eng = load_real(model_id)
    r = eng.decode(decode_audio_file(REF_WAV), True)
    assert r.words and all(w.end_time >= w.start_time for w in r.words)
    assert " ".join(w.text for w in r.words).lower().split() == r.text.lower().split()


LOCAL_110M = (REF_WAV.parents[3] / "sherpa_onnx_models" / "sherpa-onnx-nemo-parakeet-tdt_ctc-110m-en-int8")


def _spec_110m():
    from pathlib import Path
    return ModelSpec(id="local-fast", row_id="local-fast", label="110M", engine="sherpa-nemo-ctc", variant="int8",
                     files=[FileSpec(name="model.int8.onnx", arg="--nemo-ctc-model"),
                            FileSpec(name="tokens.txt", arg="--tokens")], model_dir=Path(LOCAL_110M))


@pytest.mark.real
def test_cuda_without_gpu_is_refused_not_silently_cpu():
    """sherpa falls back to the CPU by itself (a line on stderr, no exception). The engine must refuse."""
    import shutil
    if not LOCAL_110M.exists() or shutil.which("nvidia-smi"):
        pytest.skip("needs the toolbar's bundled 110M files and a box with no GPU")
    e = create_engine(_spec_110m())
    with pytest.raises(ModelError, match="fell back to the CPU"):
        e.load(_spec_110m(), "cuda", 2)
    assert e.info() == {}


@pytest.mark.real
def test_bundled_110m_on_cpu_matches_reference_and_has_word_times():
    if not LOCAL_110M.exists():
        pytest.skip("the toolbar's bundled 110M files are not here")
    e = create_engine(_spec_110m())
    e.load(_spec_110m(), "cpu", 4)
    assert e.info()["provider"] == "cpu"
    r = e.decode(decode_audio_file(REF_WAV), True)
    assert wer(REF_TXT.read_text(), r.text) == 0
    assert r.words and all(w.end_time >= w.start_time for w in r.words)
    assert [w.text.lower() for w in r.words] == r.text.lower().split()
