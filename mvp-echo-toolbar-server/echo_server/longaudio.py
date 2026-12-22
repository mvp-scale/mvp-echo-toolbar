"""Long-audio handling: a port of the toolbar's long-transcribe.ts.

Short audio is one pass. Long audio is cut into chunks of `chunk_s` with `context_s` of
read-only audio on each side, decoded one at a time (or `batch` at a time when the engine
has a batch route), and joined:
  - with word times: a word belongs to the chunk that owns its midpoint;
  - without: the overlapping words of neighbouring windows are matched and merged.
Audio is sliced, never filtered.
"""
from __future__ import annotations

import math
import re
from dataclasses import dataclass
from typing import Optional

import numpy as np

from .types import (SAMPLE_RATE as RATE, DecodeResult, EchoError, Engine, LongResult,
                    RecordedLimits, StopCheck, TimedWord)

DEFAULT_LIMITS = RecordedLimits(single_pass_max_s=90.0, chunk_s=30.0, context_s=2.0, batch=1)

TAIL_MIN_S = 0.16     # a shorter tail is folded into the chunk before it
RETRY_EXTRA_S = 1.0   # extra context for the one retry of a window that had sound but came back empty
SEAM_WORDS = 24       # words compared at each side of a seam
SOUND_RMS = 0.005


class Cancelled(EchoError):
    """The caller no longer wants the answer (the client went away). Decoding stopped early."""


@dataclass
class Window:
    from_s: float   # audio sent to the decoder
    to_s: float
    lo: float       # the span whose words this window owns
    hi: float


def _js_round(x: float) -> int:
    return int(math.floor(x + 0.5))


def usable(limits: Optional[RecordedLimits]) -> RecordedLimits:
    def positive(v, fallback):
        return v if isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v) and v > 0 else fallback

    d = DEFAULT_LIMITS
    ctx = getattr(limits, "context_s", None)
    context_s = ctx if isinstance(ctx, (int, float)) and not isinstance(ctx, bool) and ctx >= 0 else d.context_s
    return RecordedLimits(
        single_pass_max_s=positive(getattr(limits, "single_pass_max_s", None), d.single_pass_max_s),
        chunk_s=positive(getattr(limits, "chunk_s", None), d.chunk_s),
        context_s=context_s,
        batch=int(math.floor(positive(getattr(limits, "batch", None), 1))),
    )


def plan_windows(duration_s: float, limits: RecordedLimits) -> list[Window]:
    chunk_s, context_s = limits.chunk_s, limits.context_s
    starts: list[float] = []
    c = 0.0
    while c < duration_s:
        starts.append(c)
        c += chunk_s
    if len(starts) > 1 and duration_s - starts[-1] < TAIL_MIN_S:
        starts.pop()
    out = []
    for i, c in enumerate(starts):
        last = i == len(starts) - 1
        out.append(Window(
            from_s=max(0.0, c - context_s),
            to_s=duration_s if last else min(duration_s, c + chunk_s + context_s),
            lo=-math.inf if i == 0 else c,
            hi=math.inf if last else c + chunk_s,
        ))
    return out


def _norm(w: str) -> str:
    return re.sub(r"[\W_]", "", w.lower())


def _split(s) -> list[str]:
    return str(s or "").split()


def _longest_run(a: list[str], b: list[str]) -> tuple[int, int, int]:
    best = (0, 0, 0)
    row = [0] * (len(b) + 1)
    for i in range(1, len(a) + 1):
        for j in range(len(b), 0, -1):
            row[j] = row[j - 1] + 1 if a[i - 1] != "" and a[i - 1] == b[j - 1] else 0
            if row[j] > best[2]:
                best = (i - row[j], j - row[j], row[j])
    return best


def _common_pairs(a: list[str], b: list[str]) -> list[tuple[int, int]]:
    ln = [[0] * (len(b) + 1) for _ in range(len(a) + 1)]
    for i in range(len(a) - 1, -1, -1):
        for j in range(len(b) - 1, -1, -1):
            ln[i][j] = ln[i + 1][j + 1] + 1 if a[i] != "" and a[i] == b[j] else max(ln[i + 1][j], ln[i][j + 1])
    out = []
    i = j = 0
    while i < len(a) and j < len(b):
        if a[i] != "" and a[i] == b[j]:
            out.append((i, j))
            i += 1
            j += 1
        elif ln[i + 1][j] >= ln[i][j + 1]:
            i += 1
        else:
            j += 1
    return out


def merge_by_text(a: str, b: str) -> str:
    """Join two texts whose audio overlaps. No credible match: keep both whole."""
    left, right = _split(a), _split(b)
    if not left or not right:
        return " ".join(left + right)
    offset = max(0, len(left) - SEAM_WORDS)
    tail = [_norm(w) for w in left[offset:]]
    head = [_norm(w) for w in right[:SEAM_WORDS]]
    i, j, n = _longest_run(tail, head)
    if n >= 2 or (n == 1 and i == len(tail) - 1 and j == 0):
        return " ".join(left[:offset + i + n] + right[j + n:])
    pairs = _common_pairs(tail, head)
    if len(pairs) >= 3:
        pi, pj = pairs[len(pairs) >> 1]
        return " ".join(left[:offset + pi + 1] + right[pj + 1:])
    return " ".join(left + right)


def has_sound(pcm: np.ndarray) -> bool:
    frame = RATE // 10
    for i in range(0, len(pcm), frame):
        seg = pcm[i:i + frame]
        if len(seg) and math.sqrt(float(np.mean(seg.astype(np.float64) ** 2))) > SOUND_RMS:
            return True
    return False


def _words_of(r: DecodeResult) -> Optional[list[TimedWord]]:
    return r.words if r.words else None


def _windowed(engine: Engine, pcm: np.ndarray, limits: RecordedLimits, should_stop: Optional[StopCheck]) -> tuple[str, str, int]:
    duration_s = len(pcm) / RATE

    def cut(from_s: float, to_s: float) -> np.ndarray:
        return pcm[_js_round(from_s * RATE):_js_round(to_s * RATE)].copy()  # a copy every time

    def check():
        if should_stop and should_stop():
            raise Cancelled("the client went away; decoding stopped")

    windows = plan_windows(duration_s, limits)
    size = limits.batch if getattr(engine, "decode_batch", None) else 1
    heard = []
    group: list = []
    for i, w in enumerate(windows):
        check()
        if size > 1 and i % size == 0:
            try:
                got = engine.decode_batch([cut(x.from_s, x.to_s) for x in windows[i:i + size]], True)
                group = list(got) if got else []   # None = no batch route: window by window
            except Exception:
                group = []   # a batch that fails as a whole is decoded window by window
        from_s = w.from_s
        r = group[i % size] if size > 1 and (i % size) < len(group) else None
        if r is None:
            r = engine.decode(cut(from_s, w.to_s), True)
        own = cut(max(0.0, w.lo), min(duration_s, w.hi))
        if not (r.text or "").strip() and has_sound(own):
            check()
            from_s = max(0.0, w.from_s - RETRY_EXTRA_S)
            r = engine.decode(cut(from_s, min(duration_s, w.to_s + RETRY_EXTRA_S)), True)
        heard.append((w, from_s, (r.text or "").strip(), _words_of(r)))
    # Timed only when every window that said something timed it; otherwise all are joined as text.
    if all((not text) or words for _, _, text, words in heard):
        out = []
        for w, off, _, words in heard:
            for word in words or []:
                mid = off + (word.start_time + word.end_time) / 2
                if w.lo <= mid < w.hi:
                    out.append(word.text.strip())
        return " ".join(x for x in out if x), "words", len(windows)
    text = ""
    for _, _, t, _ in heard:
        text = merge_by_text(text, t)
    return text, "text", len(windows)


def transcribe_long(engine: Engine, pcm: np.ndarray, limits: Optional[RecordedLimits],
                    *, should_stop: Optional[StopCheck] = None) -> LongResult:
    lim = usable(limits)
    pcm = np.ascontiguousarray(pcm, dtype=np.float32)
    duration_s = len(pcm) / RATE
    if should_stop and should_stop():
        raise Cancelled("the client went away; decoding stopped")
    if duration_s <= lim.single_pass_max_s:
        r = engine.decode(pcm.copy(), False)
        text = (r.text or "").strip()
        # Some engines answer long one-shot audio with nothing at all: cut it up instead.
        if text or duration_s <= lim.chunk_s + 2 * lim.context_s or not has_sound(pcm):
            return LongResult(text=text, duration=duration_s, windows=1, merged_by="single")
    text, how, n = _windowed(engine, pcm, lim, should_stop)
    return LongResult(text=text, duration=duration_s, windows=n, merged_by=how)
