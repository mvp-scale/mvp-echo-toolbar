"""Port of the toolbar's test/recorded-long.test.mjs, with a fake engine."""
import numpy as np
import pytest

from echo_server.longaudio import (Cancelled, DEFAULT_LIMITS, merge_by_text, plan_windows,
                                   transcribe_long)
from echo_server.types import DecodeResult, RecordedLimits, TimedWord

SR = 16000
LIMITS = RecordedLimits(90, 30, 2)


def audio(s):
    return np.full(round(s * SR), 0.1, dtype=np.float32)


def span(w):
    return [round(w.from_s, 2), round(w.to_s, 2)]


class Fake:
    """decode_fn(window, words) -> DecodeResult | dict; batch_fn optional."""
    def __init__(self, decode_fn, batch_fn=None):
        self.decode_fn, self.batch_fn = decode_fn, batch_fn
        self.calls = []
        if batch_fn is None:
            self.decode_batch = None

    def decode(self, pcm, words):
        self.calls.append((len(pcm) / SR, words))
        r = self.decode_fn(pcm, words)
        return r if isinstance(r, DecodeResult) else DecodeResult(**r)

    def decode_batch(self, wins, words):  # replaced by None in __init__ when no batch_fn
        return self.batch_fn(wins, words)


def test_window_plan():
    plan = plan_windows(100, LIMITS)
    assert [span(w) for w in plan] == [[0, 32], [28, 62], [58, 92], [88, 100]]
    assert [(w.lo, w.hi) for w in plan] == [(-float("inf"), 30), (30, 60), (60, 90), (90, float("inf"))]


def test_short_tail_folded():
    plan = plan_windows(90.1, LIMITS)
    assert len(plan) == 3 and plan[-1].to_s == 90.1


def test_default_limits():
    assert (DEFAULT_LIMITS.single_pass_max_s, DEFAULT_LIMITS.chunk_s, DEFAULT_LIMITS.context_s) == (90, 30, 2)


def test_short_audio_single_pass_no_words():
    e = Fake(lambda w, o: {"text": "all of it"})
    r = transcribe_long(e, audio(80), None)
    assert e.calls == [(80, False)] and r.text == "all of it" and r.merged_by == "single"
    assert r.duration == 80


def test_long_audio_in_order_asking_for_words():
    e = Fake(lambda w, o: {"text": "x", "words": [TimedWord("x", 3, 3.2)]})
    transcribe_long(e, audio(100), LIMITS)
    assert [c[0] for c in e.calls] == [32, 34, 34, 12] and all(c[1] for c in e.calls)


def test_each_decode_gets_a_copy():
    pcm = audio(100)

    def d(w, o):
        w.fill(9)
        return {"text": "x"}
    transcribe_long(Fake(d), pcm, LIMITS)
    assert np.allclose(pcm, 0.1)


def test_timed_words_owned_by_midpoint_exactly_once():
    limits = RecordedLimits(10, 30, 2)
    froms = [0, 28, 58]
    k = [0]

    def d(w, o):
        frm = froms[k[0]]; k[0] += 1
        words = [TimedWord(f"w{frm + s}", s + 0.1, s + 0.5) for s in range(int(len(w) / SR - 0.5) + 1) if s < len(w) / SR - 0.5]
        return {"text": " ".join(x.text for x in words), "words": words}
    r = transcribe_long(Fake(d), audio(70), limits)
    assert r.text == " ".join(f"w{i}" for i in range(70)) and r.merged_by == "words"


def test_text_join_on_overlap():
    texts = iter(["the quick brown fox jumps over the lazy dog near the",
                  "dog near the river and then it sleeps until the morning",
                  "until the morning comes again"])
    r = transcribe_long(Fake(lambda w, o: {"text": next(texts)}), audio(70), RecordedLimits(10, 30, 2))
    assert r.text == "the quick brown fox jumps over the lazy dog near the river and then it sleeps until the morning comes again"
    assert r.merged_by == "text"


def test_merge_by_text():
    assert merge_by_text("We met on Tuesday.", "on tuesday and left") == "We met on Tuesday. and left"
    assert merge_by_text("alpha beta", "gamma delta") == "alpha beta gamma delta"
    assert merge_by_text("", "gamma") == "gamma"
    assert merge_by_text("alpha", "") == "alpha"


def test_empty_window_with_speech_retried_once_with_more_context():
    n = [0]

    def d(w, o):
        n[0] += 1
        return {"text": "" if n[0] == 2 else f"t{n[0]}"}
    e = Fake(d)
    r = transcribe_long(e, audio(100), LIMITS)
    lens = [c[0] for c in e.calls]
    assert len(lens) == 5 and lens[2] > lens[1] and "t3" in r.text


def test_silent_window_not_retried():
    e = Fake(lambda w, o: {"text": ""})
    transcribe_long(e, np.zeros(100 * SR, dtype=np.float32), LIMITS)
    assert len(e.calls) == 4


def test_empty_single_pass_on_long_speech_falls_back_to_windows():
    e = Fake(lambda w, o: {"text": "" if len(w) / SR > 40 else "ok"})
    r = transcribe_long(e, audio(70), LIMITS)
    assert e.calls[0][0] == 70 and len(e.calls) > 1 and "ok" in r.text


def test_failed_decode_raises():
    def boom(w, o):
        raise RuntimeError("boom")
    with pytest.raises(RuntimeError, match="boom"):
        transcribe_long(Fake(boom), audio(100), LIMITS)


def test_nonsense_limits_fall_back_to_defaults():
    e = Fake(lambda w, o: {"text": "x"})
    transcribe_long(e, audio(100), RecordedLimits(0, 0, -1))
    assert [c[0] for c in e.calls] == [32, 34, 34, 12]


# ---- batching ----
def run_batch(batch, fail=False, empty=False):
    batches, singles = [], []
    k = [0]

    def single(w, o):
        singles.append(len(w) / SR)
        r = {"text": f"s{k[0]}"}
        k[0] += 1
        return r

    def bfn(ws, o):
        batches.append((len(ws), o))
        if fail:
            raise RuntimeError("boom")
        return [DecodeResult(text="" if empty and i == 0 else f"b{len(batches)}{i}") for i in range(len(ws))]
    r = transcribe_long(Fake(single, bfn), audio(100), RecordedLimits(90, 30, 2, batch))
    return r, batches, singles


def test_batch_groups_in_order():
    r, batches, singles = run_batch(3)
    assert batches == [(3, True), (1, True)] and not singles
    assert r.text == "b10 b11 b12 b20"


def test_batch_one_never_calls_batch():
    r, batches, singles = run_batch(1)
    assert (len(batches), len(singles)) == (0, 4)


def test_batch_empty_window_retried_alone():
    r, batches, singles = run_batch(4, empty=True)
    assert len(singles) == 1 and r.text == "s0 b11 b12 b13"


def test_batch_failure_decoded_one_by_one():
    r, batches, singles = run_batch(4, fail=True)
    assert len(singles) == 4 and r.text == "s0 s1 s2 s3"


def test_batch_none_means_no_route():
    e = Fake(lambda w, o: {"text": "x"}, lambda ws, o: None)
    transcribe_long(e, audio(100), RecordedLimits(90, 30, 2, 4))
    assert len(e.calls) == 4


def test_short_audio_stays_single_with_batch():
    called = []
    e = Fake(lambda w, o: {"text": "x"}, lambda ws, o: called.append(1) or [])
    transcribe_long(e, audio(20), RecordedLimits(90, 30, 2, 8))
    assert not called


def test_cancel_between_windows():
    e = Fake(lambda w, o: {"text": "x"})
    n = [0]

    def stop():
        n[0] += 1
        return n[0] > 3
    with pytest.raises(Cancelled):
        transcribe_long(e, audio(100), LIMITS, should_stop=stop)
    assert len(e.calls) < 4
