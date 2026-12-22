"""Send the 10-minute clip to the server the way the toolbar does, then report time and WER.

  python long_clip.py --url http://127.0.0.1:8000 [--key K] [--model local-fast] [--max-wer 2]

Needs the fixtures from make_fixtures.py. Exit 0 = the WER bar was met. Standard library only.
"""
from __future__ import annotations

import argparse
import json
import re
import sys
import time
import urllib.request
import uuid
from pathlib import Path

FIX = Path(__file__).resolve().parent.parent.parent / ".cache" / "fixtures"


def words(text: str) -> list[str]:
    return re.sub(r"[^a-z0-9' ]+", " ", text.lower()).split()


def wer(ref: list[str], hyp: list[str]) -> float:
    prev = list(range(len(hyp) + 1))
    for i, r in enumerate(ref, 1):
        cur = [i]
        for j, h in enumerate(hyp, 1):
            cur.append(min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (r != h)))
        prev = cur
    return prev[-1] / max(len(ref), 1)


def post_audio(url: str, wav: Path, model: str, key: str, timeout: float) -> dict:
    """multipart POST, same fields as the toolbar's RemoteAdapter."""
    boundary = uuid.uuid4().hex
    parts = []
    for name, value in (("model", model), ("response_format", "verbose_json"), ("language", "en")):
        parts.append(f'--{boundary}\r\nContent-Disposition: form-data; name="{name}"\r\n\r\n{value}\r\n'.encode())
    parts.append(f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="{wav.name}"\r\n'
                 f"Content-Type: audio/wav\r\n\r\n".encode() + wav.read_bytes() + b"\r\n")
    parts.append(f"--{boundary}--\r\n".encode())
    req = urllib.request.Request(f"{url.rstrip('/')}/v1/audio/transcriptions", data=b"".join(parts), method="POST",
                                 headers={"Content-Type": f"multipart/form-data; boundary={boundary}"})
    if key:
        req.add_header("Authorization", f"Bearer {key}")
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read())


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--url", default="http://127.0.0.1:8000")
    ap.add_argument("--key", default="")
    ap.add_argument("--model", default="gpu-english")
    ap.add_argument("--max-wer", type=float, default=2.0, help="percent")
    ap.add_argument("--timeout", type=float, default=600.0)
    ap.add_argument("--fixtures", default=str(FIX))
    a = ap.parse_args(argv)
    fix = Path(a.fixtures)
    ref = words((fix / "long-600s.txt").read_text())
    t0 = time.monotonic()
    out = post_audio(a.url, fix / "long-600s.wav", a.model, a.key, a.timeout)
    secs = time.monotonic() - t0
    err = 100 * wer(ref, words(out.get("text", "")))
    audio = float(out.get("duration") or 600)
    ok = err <= a.max_wer
    print(f"10-minute clip: {secs:.0f} s to transcribe {audio:.0f} s of audio ({audio / max(secs, 0.001):.0f}x real time), "
          f"WER {err:.1f}% (bar {a.max_wer:g}%), model {out.get('model', '?')}: {'PASS' if ok else 'FAIL'}")
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
