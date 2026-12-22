import pytest
from echo_server.config import Config
from echo_server.types import ModelError


def test_defaults():
    c = Config.from_env({})
    assert c.model == "local-parakeet-v2" and c.provider == "cuda" and c.queue_max == 8
    assert c.allow_cpu_fallback is False


def test_overrides_and_token_hidden():
    c = Config.from_env({"MODEL": "local-fast", "PROVIDER": "CPU", "HF_TOKEN": "abc", "QUEUE_MAX": "0"})
    assert (c.model, c.provider, c.queue_max) == ("local-fast", "cpu", 0)
    assert "abc" not in c.to_json()


@pytest.mark.parametrize("env", [{"PROVIDER": "tpu"}, {"NUM_THREADS": "x"}, {"NUM_THREADS": "0"}])
def test_bad_values_refused(env):
    with pytest.raises(ModelError):
        Config.from_env(env)


def test_paths_are_made_absolute():
    c = Config.from_env({"MODEL_DIR": ".cache/models", "KEYS_FILE": "k/api-keys.json"})
    assert c.model_dir.startswith("/") and c.keys_file.startswith("/")
