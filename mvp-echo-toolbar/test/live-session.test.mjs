import { test, describe } from 'node:test';
import assert from 'node:assert';
const { liveConfigFor } = await import('../app/renderer/app/live/live-config.ts');
const { createLiveSession } = await import('../app/renderer/app/live/live-session.ts');
const { energyVad } = await import('../app/renderer/app/live/vad.ts');

const SR = 16000;
const settle = async () => { for (let i = 0; i < 80; i++) await new Promise((r) => setImmediate(r)); };
const ok = (text) => ({ ok: true, text });
const bad = (terminal = false) => ({ ok: false, code: 'run-failed', error: 'it failed', terminal });

/**
 * A recording described as spans of sound: `[[from, to], ...]` seconds are loud,
 * the rest silent. `reply(call)` answers each decode.
 */
function rig({ sound = [[0, 600]], soft = [], reply = () => ok('words'), cfg = liveConfigFor('local'), to16k, vad, level = () => 0.1 } = {}) {
  const calls = []; const views = []; const logs = []; const terminals = [];
  const within = (spans, i) => spans.some(([a, b]) => i >= a * SR && i < b * SR);
  const sample = (i) => (within(sound, i) ? level(i / SR) : within(soft, i) ? 0.04 : 0);
  const span = (from, to) => {
    const out = new Float32Array(Math.max(0, Math.round(to * SR) - Math.round(from * SR)));
    for (let i = 0; i < out.length; i++) out[i] = sample(Math.round(from * SR) + i);
    return out;
  };
  const session = createLiveSession({
    cfg,
    readRaw: (a, b) => ({ pcm: span(a, b), rate: SR }),
    to16k: to16k ?? (async (p) => p),
    vad: vad ?? energyVad(),
    transcribe: async (pcm, c) => { calls.push({ seconds: pcm.length / SR, ...c }); return reply(calls.length, pcm); },
    publish: (v) => views.push(v),
    onTerminal: (r) => terminals.push(r),
    log: (l) => logs.push(l),
  });
  return {
    session, calls, views, logs, terminals, span,
    /** Audio arrives in 100 ms frames up to `s`. */
    async to(s) {
      for (let t = Math.round((this.at ?? 0) * 10) + 1; t <= Math.round(s * 10); t++) { session.onAudio(t / 10); await settle(); }
      this.at = s;
    },
    stop(s) { return session.stop({ pcm16k: span(0, s) }); },
    committed: () => views.at(-1)?.committed ?? '',
  };
}

describe('buffered live', () => {
  test('a soft-cap cut never repeats or loses words already released past it', async () => {
    // One word every 0.5 s of speech; the level carries the time, so the decoder knows which words it was given.
    const sound = [[0, 9], [9.4, 20]];
    const loud = (t) => sound.some(([a, b]) => t >= a && t < b);
    const words = Array.from({ length: 40 }, (_, k) => k).filter((k) => loud(k * 0.5 + 0.25));
    const reply = (_n, pcm) => {
      const i0 = pcm.findIndex((v) => v > 0.01);
      if (i0 < 0) return ok('');
      const t0 = (pcm[i0] - 0.05) * 1000 - i0 / SR;
      const t1 = t0 + pcm.length / SR;
      return ok(words.filter((k) => k * 0.5 + 0.25 >= t0 && k * 0.5 + 0.25 < t1).map((k) => `w${k}`).join(' '));
    };
    const r = rig({ sound, reply, level: (t) => 0.05 + t / 1000 });
    await r.to(22);
    const out = await r.stop(22);
    assert.strictEqual(out.text, words.map((k) => `w${k}`).join(' '));
  });

  test('the whole open buffer is decoded again every 300 ms, once it holds 400 ms', async () => {
    const r = rig();
    await r.to(0.3);
    assert.strictEqual(r.calls.length, 0);
    await r.to(1.6);
    assert.deepStrictEqual(r.calls.map((c) => c.seconds), [0.4, 0.7, 1.0, 1.3, 1.6]);
  });

  test('a word appears after four decodes agree, the rest stays tentative', async () => {
    const texts = ['one', 'one two', 'one two', 'one two three', 'one two three four'];
    const r = rig({ reply: (n) => ok(texts[n - 1] ?? texts.at(-1)) });
    await r.to(1.0);
    assert.strictEqual(r.committed(), '');
    assert.strictEqual(r.views.at(-1).tentative, 'one two');
    await r.to(1.3);
    assert.strictEqual(r.committed(), 'one');
    assert.strictEqual(r.views.at(-1).tentative, 'two three');
  });

  test('silence is never decoded', async () => {
    const r = rig({ sound: [] });
    await r.to(5);
    const out = await r.stop(5);
    assert.strictEqual(r.calls.length, 0);
    assert.strictEqual(out.text, '');
  });

  test('600 ms of quiet commits the utterance and the next one starts fresh', async () => {
    const r = rig({ sound: [[0, 1], [3, 4]], reply: (_n, pcm) => ok(pcm.length > 0 ? 'hello there' : '') });
    await r.to(2);
    assert.strictEqual(r.committed(), 'hello there');
    const before = r.calls.length;
    await r.to(2.8);
    assert.strictEqual(r.calls.length, before, 'quiet is not decoded');
    await r.to(3.6);
    assert.ok(r.calls.at(-1).seconds < 1.3, 'only a short lead-in of the silence is kept');
    await r.to(5);
    assert.strictEqual(r.committed(), 'hello there hello there');
  });

  test('sentence mode (terminals) shows nothing until the pause, then the whole sentence', async () => {
    const r = rig({ sound: [[0, 2]], reply: () => ok('git status'), cfg: liveConfigFor('local', { emit: 'sentence' }) });
    await r.to(1.9);
    assert.strictEqual(r.committed(), '');
    await r.to(3);
    assert.strictEqual(r.committed(), 'git status');
  });

  test('past the soft cap the buffer is cut at the last quiet gap', async () => {
    const r = rig({ sound: [[0, 9], [9.4, 20]] });
    await r.to(13);
    assert.ok(r.calls.some((c) => c.seconds > 9 && c.seconds < 9.5), 'cut inside the gap');
    assert.ok(r.calls.at(-1).seconds < 5, 'the next buffer starts after the cut');
  });

  test('the buffer never grows past the hard cap', async () => {
    const r = rig();
    await r.to(31);
    assert.ok(Math.max(...r.calls.map((c) => c.seconds)) <= 28.3);
    assert.ok(r.calls.at(-1).seconds < 5);
  });

  test('speech that decodes to nothing is retried with silence around it', async () => {
    const r = rig({ reply: (n) => ok(n === 1 ? '' : 'found') });
    await r.to(0.4);
    assert.strictEqual(r.calls.length, 2);
    assert.ok(Math.abs(r.calls[1].seconds - 1.4) < 0.01);
  });

  test('one decode at a time, however much audio arrives (no batching)', async () => {
    let active = 0; let release;
    const r = rig({ reply: async () => { assert.strictEqual(active, 0); active++; await new Promise((res) => { release = res; }); active--; return ok('x'); } });
    await r.to(3);
    assert.strictEqual(r.calls.length, 1);
    release(); await settle();
    assert.strictEqual(r.calls.length, 2);
    assert.ok(Math.abs(r.calls[1].seconds - 3) < 0.01, 'the next decode takes all of it');
    release(); await settle();
  });

  test('stop decodes what is left, commits it and publishes active:false', async () => {
    const r = rig({ reply: () => ok('tail words') });
    await r.to(1);
    const out = await r.stop(1.5);
    assert.strictEqual(out.text, 'tail words');
    assert.strictEqual(out.failedChunks, 0);
    assert.strictEqual(r.calls.at(-1).final, true);
    assert.deepStrictEqual([r.views.at(-1).active, r.views.at(-1).committed, r.views.at(-1).tentative], [false, 'tail words', '']);
  });

  test('a failed decode keeps the audio and the next one takes it', async () => {
    const r = rig({ reply: (n) => (n === 1 ? bad() : ok('recovered')) });
    await r.to(1);
    const out = await r.stop(1);
    assert.strictEqual(out.text, 'recovered');
    assert.strictEqual(out.failedChunks, 0);
  });

  test('a failed last decode keeps what was heard before and reports the gap', async () => {
    let fail = false;
    const r = rig({ reply: () => (fail ? bad() : ok('kept words')) });
    await r.to(1);
    fail = true;
    const out = await r.stop(1.2);
    assert.strictEqual(out.text, 'kept words');
    assert.strictEqual(out.failedChunks, 1);
  });

  test('a terminal error calls onTerminal and makes no further calls', async () => {
    const r = rig({ reply: () => bad(true) });
    await r.to(2);
    await r.stop(2);
    assert.strictEqual(r.calls.length, 1);
    assert.deepStrictEqual(r.terminals, ['it failed']);
  });

  test('abort drops a late result', async () => {
    let release;
    const r = rig({ reply: async () => { await new Promise((res) => { release = res; }); return ok('late'); } });
    await r.to(1);
    r.session.abort();
    release(); await settle();
    assert.strictEqual(r.views.filter((v) => v.committed || v.tentative).length, 0);
    assert.strictEqual(r.session.isActive(), false);
  });

  test('resampler rounding does not drift the frame clock, and no dictated text is logged', async () => {
    const r = rig({ sound: [[0, 1]], reply: () => ok('zebra quartz'), to16k: async (p) => new Float32Array([...p, 0.1]) });
    await r.to(3);
    const out = await r.stop(3);
    assert.strictEqual(out.text, 'zebra quartz');
    assert.deepStrictEqual(r.logs.filter((l) => /zebra|quartz/.test(l)), []);
  });
});

describe('none mode', () => {
  test('nothing while recording, one call at stop', async () => {
    const r = rig({ cfg: liveConfigFor('local', { none: true }) });
    await r.to(30);
    assert.strictEqual(r.calls.length, 0);
    const out = await r.stop(30);
    assert.strictEqual(r.calls.length, 1);
    assert.strictEqual(out.text, 'words');
  });
});

describe('native streaming', () => {
  test('audio of a failed decode is fed again, and a recovered failure is not counted', async () => {
    let fail = true;
    const r = rig({ cfg: liveConfigFor('webgpu', { streaming: true }), reply: () => { if (fail) { fail = false; return bad(); } return ok('hello there'); } });
    await r.to(3);
    const fed = r.calls.reduce((n, c) => n + c.seconds, 0) - r.calls[0].seconds;
    assert.ok(Math.abs(fed - 3) < 1.2, `everything but the unsent tail was fed once: ${fed}`);
    const out = await r.stop(3);
    assert.strictEqual(out.failedChunks, 0);
    assert.ok(Math.abs(r.calls.reduce((n, c) => n + c.seconds, 0) - r.calls[0].seconds - 3) < 0.05, 'all 3 s reached the model');
  });

  const stream = (over = {}) => liveConfigFor('webgpu', { streaming: true, ...over });
  /** The model's cumulative text, by seconds of audio heard. */
  function streaming({ says, cfg = stream(), sound } = {}) {
    let heard = 0;
    const r = rig({ cfg, sound, reply: (_n, pcm) => { heard += pcm.length / SR; return ok(says(heard)); } });
    r.heard = () => heard;
    return r;
  }

  test('only new audio is fed, in steps, and complete words are released at once', async () => {
    const r = streaming({ says: (s) => (s < 1 ? 'hel' : 'hello wor') });
    await r.to(0.6);
    assert.strictEqual(r.committed(), '', 'the last word may still grow');
    await r.to(1.8);
    assert.strictEqual(r.committed(), 'hello');
    assert.strictEqual(r.views.at(-1).tentative, 'wor');
    assert.ok(r.calls.every((c) => c.seconds < 0.75), 'never the whole buffer again');
    assert.deepStrictEqual(r.calls.map((c) => c.seq), r.calls.map((_c, i) => i));
  });

  test('the VAD ends the sentence; stop flushes the stream', async () => {
    const r = streaming({ says: (s) => (s < 3 ? 'one two' : 'one two three'), sound: [[0, 1], [3, 4]] });
    await r.to(2.5);
    assert.strictEqual(r.committed(), 'one two');
    await r.to(3.9);
    const out = await r.stop(4);
    assert.strictEqual(out.text, 'one two three');
    assert.strictEqual(r.calls.at(-1).final, true);
    assert.ok(Math.abs(r.heard() - 4) < 0.02, 'every sample was fed exactly once');
  });

  test('sentence mode releases only at the pause', async () => {
    const r = streaming({ says: () => 'ls minus la', cfg: stream({ emit: 'sentence' }), sound: [[0, 2]] });
    await r.to(2);
    assert.strictEqual(r.committed(), '');
    await r.to(4);
    assert.strictEqual(r.committed(), 'ls minus la');
  });
});

describe('speech threshold hysteresis', () => {
  // loud = 0.6 (above the 0.5 entry), soft = 0.4 (between exit and entry), silence = 0
  const graded = { async probability(f) { const m = Math.max(...f); return m > 0.08 ? 0.6 : m > 0 ? 0.4 : 0; } };

  test('the exit threshold sits 0.15 below the entry threshold', () => {
    const c = liveConfigFor('local');
    assert.strictEqual(c.speechProb, 0.5);
    assert.strictEqual(c.speechExitProb, 0.35);
    assert.strictEqual(liveConfigFor('webgpu', { streaming: true }).speechExitProb, 0.35);
  });

  test('speech that fades below the entry threshold is still speech: no commit', async () => {
    const r = rig({ sound: [[0, 1]], soft: [[1, 3]], vad: graded, reply: () => ok('git status'), cfg: liveConfigFor('local', { emit: 'sentence' }) });
    await r.to(2.8);
    assert.strictEqual(r.committed(), '');
    await r.to(4);
    assert.strictEqual(r.committed(), 'git status');
  });

  test('a soft sound alone never starts speech', async () => {
    const r = rig({ sound: [], soft: [[0, 3]], vad: graded });
    await r.to(3);
    assert.strictEqual(r.calls.length, 0);
  });
});
