"""Score the server on real speech: every clip in a folder against its verbatim reference.

  python real_speech.py --url http://127.0.0.1:8000 --key K --clips DIR --refs FILE \
      --label TEXT --out FILE

For each NAME.wav in DIR that has an entry in the refs file, POST it, then compare
words(refs[NAME]["verbatim"]) with words(text). Appends one JSON line to --out.
Exit 0 = every request succeeded. Exit 1 = a request failed. Standard library only.
"""
from __future__ import annotations

import argparse
import json
import sys
import time
import urllib.request
from pathlib import Path

from long_clip import post_audio, words

COLLAPSE_RUN = 6  # this many reference words in a row deleted = a collapsed clip


def score(ref: list[str], hyp: list[str]) -> tuple[int, int, int, int]:
    """Return (substitutions, deletions, insertions, longest run of deleted reference words)."""
    n, m = len(ref), len(hyp)
    d = [[0] * (m + 1) for _ in range(n + 1)]
    for i in range(n + 1):
        d[i][0] = i
    for j in range(m + 1):
        d[0][j] = j
    for i in range(1, n + 1):
        for j in range(1, m + 1):
            d[i][j] = min(d[i - 1][j - 1] + (ref[i - 1] != hyp[j - 1]),
                          d[i - 1][j] + 1,
                          d[i][j - 1] + 1)
    sub = dele = ins = run = best = 0
    i, j = n, m
    while i > 0 or j > 0:
        if i > 0 and j > 0 and d[i][j] == d[i - 1][j - 1] + (ref[i - 1] != hyp[j - 1]):
            if ref[i - 1] != hyp[j - 1]:
                sub += 1
            run = 0
            i -= 1
            j -= 1
        elif i > 0 and d[i][j] == d[i - 1][j] + 1:
            dele += 1
            run += 1
            best = max(best, run)
            i -= 1
        else:
            ins += 1
            run = 0
            j -= 1
    return sub, dele, ins, best


def health(url: str) -> dict:
    with urllib.request.urlopen(f"{url.rstrip('/')}/health", timeout=30) as r:
        body = json.loads(r.read())
    eng = body.get("engine") or {}
    return {"model_id": eng.get("model_id"), "variant": eng.get("variant"), "provider": eng.get("provider")}


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--url", default="http://127.0.0.1:8000")
    ap.add_argument("--key", default="")
    ap.add_argument("--clips", required=True, help="folder of NAME.wav clips")
    ap.add_argument("--refs", required=True, help="JSON file: NAME -> {verbatim: ...}")
    ap.add_argument("--label", default="run")
    ap.add_argument("--out", required=True, help="JSON lines file to append to")
    ap.add_argument("--timeout", type=float, default=900.0)
    a = ap.parse_args(argv)

    refs = json.loads(Path(a.refs).read_text())
    wavs = [w for w in sorted(Path(a.clips).glob("*.wav")) if w.stem in refs]
    info = health(a.url)  # the model the server reports is the one the clips are sent to
    rows = []  # (name, ref_words, sub, del, ins, run, unk)
    t0 = time.monotonic()
    try:
        for wav in wavs:
            ref = words(refs[wav.stem]["verbatim"])
            text = post_audio(a.url, wav, info["model_id"] or "", a.key, a.timeout).get("text", "")
            sub, dele, ins, run = score(ref, words(text))
            rows.append((wav.stem, len(ref), sub, dele, ins, run, text.count("<unk>")))
    except Exception as exc:  # a failed request is the only failure this script reports
        print(f"request failed on {wav.name if wavs else '?'}: {exc}", file=sys.stderr)
        return 1
    seconds = time.monotonic() - t0

    total = sum(r[1] for r in rows)
    sub = sum(r[2] for r in rows)
    dele = sum(r[3] for r in rows)
    ins = sum(r[4] for r in rows)
    collapsed = sum(1 for r in rows if r[5] >= COLLAPSE_RUN)
    unk = sum(r[6] for r in rows)
    wer = 100 * (sub + dele + ins) / max(total, 1)

    worst = sorted(rows, key=lambda r: (r[2] + r[3] + r[4]) / max(r[1], 1), reverse=True)[:4]
    print(f"{a.label}: {len(rows)} clips, {total} words, WER {wer:.2f}% "
          f"(sub {sub}, del {dele}, ins {ins}), collapsed {collapsed}, unk {unk}, {seconds:.0f} s")
    for name, n, s, d_, i_, run, u in worst:
        err = 100 * (s + d_ + i_) / max(n, 1)
        print(f"  worst {name}: {err:.1f}% (sub {s}, del {d_}, ins {i_}, longest deletion run {run})")

    line = {"label": a.label, **info, "clips": len(rows), "words": total, "sub": sub, "del": dele,
            "ins": ins, "wer": round(wer, 2), "collapsed": collapsed, "unk": unk, "seconds": round(seconds)}
    with open(a.out, "a", encoding="utf-8") as f:
        f.write(json.dumps(line) + "\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
