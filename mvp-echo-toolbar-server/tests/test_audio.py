import subprocess
import numpy as np
import pytest
from echo_server.audio import decode_audio_bytes, decode_audio_file
from echo_server.types import AudioDecodeError


def make(tmp_path, name, args):
    p = tmp_path / name
    subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=2:sample_rate=44100", *args, str(p)], check=True)
    return p


def test_wav_stereo_44k_becomes_16k_mono(tmp_path):
    p = make(tmp_path, "a.wav", ["-ac", "2"])
    pcm = decode_audio_file(p)
    assert pcm.dtype == np.float32 and pcm.ndim == 1
    assert abs(len(pcm) - 32000) < 100 and 0.05 < np.abs(pcm).max() <= 1.0


def test_webm_opus(tmp_path):
    p = make(tmp_path, "a.webm", ["-c:a", "libopus"])
    assert abs(len(decode_audio_file(p)) - 32000) < 1600


def test_bytes(tmp_path):
    p = make(tmp_path, "a.wav", [])
    assert abs(len(decode_audio_bytes(p.read_bytes())) - 32000) < 100


def test_garbage_is_a_decode_error(tmp_path):
    p = tmp_path / "x.wav"
    p.write_bytes(b"this is not audio" * 10)
    with pytest.raises(AudioDecodeError):
        decode_audio_file(p)


def test_empty_file_is_a_decode_error(tmp_path):
    p = tmp_path / "e.wav"
    p.write_bytes(b"")
    with pytest.raises(AudioDecodeError):
        decode_audio_file(p)


def test_longer_than_max_seconds_is_refused(tmp_path):
    p = make(tmp_path, "a.wav", [])
    with pytest.raises(AudioDecodeError, match="longer than the 1 s limit"):
        decode_audio_file(p, max_seconds=1)
    assert abs(len(decode_audio_file(p, max_seconds=2)) - 32000) < 100


def test_ffmpeg_timeout_is_a_decode_error(monkeypatch):
    def run(args, **kw):
        raise subprocess.TimeoutExpired(args, kw["timeout"])
    monkeypatch.setattr(subprocess, "run", run)
    with pytest.raises(AudioDecodeError, match="60 s"):
        decode_audio_file("a.wav")
