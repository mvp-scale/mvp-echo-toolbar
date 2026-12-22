"""Build the contract-test audio from the reference clip (needs ffmpeg and numpy).

Writes to mvp-echo-toolbar-server/.cache/fixtures/:
  ref.wav, ref.txt            copy of the toolbar's wine-ref clip and its text
  ref.webm                    the same audio as the toolbar records it (ffmpeg, opus in webm)
  long-600s.wav, long-600s.txt   ref.wav repeated with 0.5 s gaps, padded to 600 s, plus the matching text
  live/live-NN.wav            short clips (about 1 to 2 s) for the live-typing run
  eval-manifest.json          manifest for scripts/eval-models.mjs
"""
from __future__ import annotations

import json
import shutil
import subprocess
import sys
import wave
from pathlib import Path

import numpy as np

HERE = Path(__file__).resolve().parent
SERVER = HERE.parent.parent
REPO = SERVER.parent
REF_DIR = REPO / "mvp-echo-toolbar" / "test" / "fixtures" / "wine-ref"
OUT = SERVER / ".cache" / "fixtures"
SR = 16000


def read_wav(path: Path) -> np.ndarray:
    with wave.open(str(path), "rb") as w:
        assert w.getframerate() == SR and w.getnchannels() == 1 and w.getsampwidth() == 2, "ref.wav must be 16 kHz mono 16-bit"
        return np.frombuffer(w.readframes(w.getnframes()), dtype=np.int16)


def write_wav(path: Path, pcm: np.ndarray) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with wave.open(str(path), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(SR)
        w.writeframes(pcm.astype(np.int16).tobytes())


def build(out: Path = OUT) -> dict:
    out.mkdir(parents=True, exist_ok=True)
    ref = read_wav(REF_DIR / "ref.wav")
    ref_txt = (REF_DIR / "ref.txt").read_text().strip()
    shutil.copy(REF_DIR / "ref.wav", out / "ref.wav")
    (out / "ref.txt").write_text(ref_txt + "\n")

    subprocess.run(["ffmpeg", "-nostdin", "-y", "-loglevel", "error", "-i", str(out / "ref.wav"),
                    "-c:a", "libopus", "-b:a", "32k", str(out / "ref.webm")], check=True)

    gap = np.zeros(SR // 2, dtype=np.int16)
    total = 600 * SR
    pieces, n, size = [], 0, 0
    while size + len(ref) + len(gap) <= total:
        pieces += [ref, gap]
        size += len(ref) + len(gap)
        n += 1
    long_pcm = np.concatenate(pieces)
    long_pcm = np.concatenate([long_pcm, np.zeros(total - len(long_pcm), dtype=np.int16)])
    write_wav(out / "long-600s.wav", long_pcm)
    (out / "long-600s.txt").write_text(" ".join([ref_txt] * n) + "\n")

    live = []
    for i, (start, length) in enumerate([(0, 1.8), (1.5, 1.6), (3.0, 1.7), (4.2, 1.5), (5.0, 1.6), (0.8, 1.2), (2.4, 1.4), (3.6, 1.3)]):
        p = out / "live" / f"live-{i:02d}.wav"
        write_wav(p, ref[int(start * SR): int((start + length) * SR)])
        live.append(p.name)

    manifest = {"clips": [{"id": "ref", "audio": "ref.wav", "referenceFile": "ref.txt",
                           "durationSec": round(len(ref) / SR, 3)}]}
    (out / "eval-manifest.json").write_text(json.dumps(manifest, indent=2))
    return {"repeats": n, "live": live, "dir": str(out)}


if __name__ == "__main__":
    info = build(Path(sys.argv[1]) if len(sys.argv) > 1 else OUT)
    print(f"fixtures ready in {info['dir']}: long clip = {info['repeats']} repeats, {len(info['live'])} live clips")
