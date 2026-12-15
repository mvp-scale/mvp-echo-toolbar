/** WP8a — live session state machine with every effect faked. */
import { test, describe } from 'node:test';
import assert from 'node:assert';
import { liveConfigFor } from '../app/renderer/app/live/live-config.ts';
import { createLiveSession } from '../app/renderer/app/live/live-session.ts';

const flatRead = (from, to) => ({ pcm: new Float32Array(Math.round((to - from) * 16000)).fill(0.1), rate: 16000 });

/** A fake engine whose replies the test releases by hand. */
function harness(over = {}) {
  const calls = [];
  const published = [];
  const logs = [];
  const terminals = [];
  let concurrent = 0;
  let maxConcurrent = 0;
  const pending = [];
  const d = {
    cfg: over.cfg || liveConfigFor('local'), // text mode, chunk 8
    readRaw: flatRead,
    to16k: async (pcm) => pcm,
    transcribe: (pcm, c) => {
      calls.push(c);
      concurrent++;
      maxConcurrent = Math.max(maxConcurrent, concurrent);
      return new Promise((resolve) => {
        pending.push((res) => { concurrent--; resolve(res); });
      });
    },
    publish: (v) => published.push(v),
    onTerminal: (r) => terminals.push(r),
    log: (l) => logs.push(l),
    ...over,
  };
  return { d, calls, published, logs, terminals, pending, maxConcurrent: () => maxConcurrent };
}
const ok = (text, words) => ({ ok: true, text, words });
const tick = () => new Promise((r) => setImmediate(r));
const silence = (s) => new Float32Array(Math.round(s * 16000));

describe('live session', () => {
  test('transcribe never overlaps, even when audio keeps arriving during a late reply', async () => {
    const h = harness();
    const s = createLiveSession(h.d);
    s.onAudio(8);
    await tick();
    s.onAudio(16);
    s.onAudio(24);
    await tick();
    assert.strictEqual(h.calls.length, 1, 'second chunk waits for the first');
    h.pending.shift()(ok('one'));
    await tick();
    assert.strictEqual(h.calls.length, 2, 'then one coalesced chunk covers the audio that arrived');
    assert.strictEqual(h.calls[1].toS, 24);
    h.pending.shift()(ok('two'));
    await tick();
    assert.strictEqual(h.maxConcurrent(), 1);
    assert.deepStrictEqual(h.published.at(-1), { active: true, committed: 'one two', tentative: '', seq: 1 });
  });

  test('a failed chunk is a gap: later chunks still run and failedChunks is reported', async () => {
    const h = harness();
    const s = createLiveSession(h.d);
    s.onAudio(8);
    await tick();
    h.pending.shift()(ok('before'));
    await tick();
    s.onAudio(16);
    await tick();
    h.pending.shift()({ ok: false, code: 'timeout', error: 'timed out', terminal: false });
    await tick();
    s.onAudio(24);
    await tick();
    assert.strictEqual(h.calls.length, 3, 'session keeps going after a failure');
    h.pending.shift()(ok('after'));
    await tick();
    const stopP = s.stop({ pcm16k: silence(24) });
    assert.deepStrictEqual(await stopP, { text: 'before after', chunks: 3, failedChunks: 1 });
  });

  test('a failed chunk does not lose earlier text', async () => {
    const h = harness();
    const s = createLiveSession(h.d);
    s.onAudio(8);
    await tick();
    h.pending.shift()(ok('earlier words'));
    await tick();
    s.onAudio(16);
    await tick();
    h.pending.shift()({ ok: false, code: 'run-failed', error: 'x', terminal: false });
    const r = await s.stop({ pcm16k: silence(16) });
    assert.strictEqual(r.text, 'earlier words');
    assert.strictEqual(r.failedChunks, 1);
  });

  test('a transcribe that throws counts as a failed chunk, never an exception', async () => {
    const h = harness({ transcribe: async () => { throw new Error('boom'); } });
    const s = createLiveSession(h.d);
    s.onAudio(8);
    await tick();
    const r = await s.stop({ pcm16k: silence(8) });
    assert.strictEqual(r.failedChunks, 1);
  });

  test('a terminal code calls onTerminal(reason) and makes no further calls', async () => {
    const h = harness();
    const s = createLiveSession(h.d);
    s.onAudio(8);
    await tick();
    h.pending.shift()({ ok: false, code: 'loader-unavailable', error: 'This model is not available yet', terminal: true });
    await tick();
    assert.deepStrictEqual(h.terminals, ['This model is not available yet']);
    s.onAudio(16);
    s.onAudio(30);
    await tick();
    assert.strictEqual(h.calls.length, 1);
    const r = await s.stop({ pcm16k: silence(30) });
    assert.strictEqual(h.calls.length, 1, 'no final chunk after a terminal error');
    assert.strictEqual(r.failedChunks, 1);
  });

  test('stop waits for the in-flight chunk, then runs the final chunk, then publishes active:false', async () => {
    const h = harness();
    const s = createLiveSession(h.d);
    s.onAudio(8);
    await tick();
    let done = false;
    const stopP = s.stop({ pcm16k: silence(10) }).then((r) => { done = true; return r; });
    await tick();
    assert.strictEqual(h.calls.length, 1, 'final chunk not started while one is in flight');
    assert.strictEqual(done, false);
    h.pending.shift()(ok('first'));
    await tick();
    assert.strictEqual(h.calls.length, 2);
    assert.ok(h.calls[1].final);
    assert.strictEqual(h.calls[1].fromS, h.calls[0].toS);
    h.pending.shift()(ok('last'));
    const r = await stopP;
    assert.strictEqual(r.text, 'first last');
    assert.strictEqual(r.chunks, 2);
    assert.deepStrictEqual(h.published.at(-1), { active: false, committed: 'first last', tentative: '', seq: 1 });
    assert.strictEqual(s.isActive(), false);
  });

  test('stop flushes the tail and returns final text', async () => {
    const h = harness();
    const s = createLiveSession(h.d);
    s.onAudio(3); // below chunkS: nothing sent yet
    await tick();
    assert.strictEqual(h.calls.length, 0);
    const stopP = s.stop({ pcm16k: silence(3) });
    await tick();
    assert.strictEqual(h.calls.length, 1);
    assert.strictEqual(h.calls[0].final, true);
    h.pending.shift()(ok('short note'));
    assert.strictEqual((await stopP).text, 'short note');
  });

  test('timestamps mode: held-back words are committed by the final chunk', async () => {
    const h = harness({ cfg: liveConfigFor('webgpu') });
    const s = createLiveSession(h.d);
    s.onAudio(3);
    await tick();
    h.pending.shift()(ok('', [{ text: 'hello', start_time: 0.2, end_time: 0.6 }, { text: 'wor', start_time: 2.8, end_time: 3.0 }]));
    await tick();
    assert.deepStrictEqual(h.published.at(-1), { active: true, committed: 'hello', tentative: 'wor', seq: 0 });
    const stopP = s.stop({ pcm16k: silence(3.5) });
    await tick();
    assert.strictEqual(h.calls[1].fromS, 2, 'final chunk re-sends the overlap');
    h.pending.shift()(ok('', [{ text: 'world', start_time: 0.8, end_time: 1.3 }]));
    assert.strictEqual((await stopP).text, 'hello world');
  });

  test('abort() drops late results and stops further calls', async () => {
    const h = harness();
    const s = createLiveSession(h.d);
    s.onAudio(8);
    await tick();
    s.abort();
    assert.strictEqual(s.isActive(), false);
    const before = h.published.length;
    h.pending.shift()(ok('late words'));
    await tick();
    s.onAudio(30);
    await tick();
    assert.strictEqual(h.calls.length, 1);
    assert.strictEqual(h.published.length, before, 'nothing published after abort');
    assert.deepStrictEqual(h.published.at(-1), { active: false, committed: '', tentative: '', seq: 0 });
    assert.strictEqual((await s.stop({ pcm16k: silence(30) })).text, '');
  });

  test('none mode: no rolling calls, exactly one call at stop', async () => {
    const h = harness({ cfg: liveConfigFor('local', 'none') });
    const s = createLiveSession(h.d);
    s.onAudio(100);
    s.onAudio(300);
    await tick();
    assert.strictEqual(h.calls.length, 0);
    const stopP = s.stop({ pcm16k: silence(12) });
    await tick();
    assert.strictEqual(h.calls.length, 1);
    assert.deepStrictEqual([h.calls[0].fromS, h.calls[0].toS, h.calls[0].final], [0, 12, true]);
    h.pending.shift()(ok('whole recording'));
    assert.strictEqual((await stopP).text, 'whole recording');
  });

  test('no dictated text is logged: "zebra quartz" never reaches log or console', async () => {
    const seen = [];
    const keys = ['log', 'info', 'warn', 'error', 'debug'];
    const saved = Object.fromEntries(keys.map((k) => [k, console[k]]));
    for (const k of keys) console[k] = (...a) => seen.push(a.join(' '));
    try {
      const h = harness({ cfg: liveConfigFor('webgpu') });
      const s = createLiveSession(h.d);
      s.onAudio(3);
      await tick();
      h.pending.shift()(ok('zebra quartz', [{ text: 'zebra', start_time: 0.1, end_time: 0.5 }, { text: 'quartz', start_time: 0.6, end_time: 1.0 }]));
      await tick();
      s.onAudio(6);
      await tick();
      h.pending.shift()({ ok: false, code: 'timeout', error: 'timed out', terminal: false });
      const stopP = s.stop({ pcm16k: silence(7) });
      await tick();
      h.pending.shift()(ok('zebra quartz again'));
      const r = await stopP;
      assert.ok(r.text.includes('zebra quartz'), 'the text itself still comes back to the caller');
      const all = [...h.logs, ...seen].join('\n');
      assert.ok(h.logs.length > 0, 'the session does log');
      assert.ok(!/zebra|quartz/i.test(all), `leaked: ${all}`);
    } finally {
      for (const k of keys) console[k] = saved[k];
    }
  });

  test('stop is idempotent and a throwing publish or log cannot break the session', async () => {
    const h = harness({ publish: () => { throw new Error('p'); }, log: () => { throw new Error('l'); } });
    const s = createLiveSession(h.d);
    s.onAudio(8);
    await tick();
    h.pending.shift()(ok('fine'));
    await tick();
    const a = s.stop({ pcm16k: silence(8) });
    const b = s.stop({ pcm16k: silence(8) });
    assert.strictEqual(a, b);
    assert.strictEqual((await a).text, 'fine');
  });
});
