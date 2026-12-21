/**
 * Every registry model works in BOTH modes, by capability data (registry.capabilitiesFor), never by name:
 *
 *   Recorded  streaming loader -> the whole recording is fed through the stream Live uses, in slices
 *             offline loader   -> single pass, or windows with context stitched together (batched only
 *                                 where the registry row says `recorded.batch`)
 *   Live      streaming loader -> new audio only, the stream is closed at stop
 *             offline loader   -> the open buffer is decoded again every step (LocalAgreement); one decode
 *                                 at a time, never batched
 *
 * The audio is fake and the "model" is a function of it (every sample carries the time it was recorded
 * at, so the words each decode can hear are known). That tests the routing and the joins for each row,
 * not the networks: Nemotron's real adapter is run separately (see the registry's speed rating).
 */
import { test, describe } from 'node:test';
import assert from 'node:assert';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const registry = require('../app/stt/model-registry');
const { engineForModel } = require('../app/stt/engine-state');

const { transcribeRecording, recordedRoute, STREAM_SLICE_S } = await import('../app/renderer/app/recorded/transcribe-recording.ts');
const { liveConfigFor } = await import('../app/renderer/app/live/live-config.ts');
const { createLiveSession } = await import('../app/renderer/app/live/live-session.ts');
const { energyVad } = await import('../app/renderer/app/live/vad.ts');
const { footerLine } = await import('../app/renderer/app/engine-status-label.ts');
const { safetyTimeoutMs } = await import('../app/renderer/app/recording-job.ts');

const SR = 16000;
const settle = async () => { for (let i = 0; i < 80; i++) await new Promise((r) => setImmediate(r)); };

const runnable = (row) => registry.LOADERS[row.loader]?.runtime === true && !['unavailable', 'retired'].includes(row.status);
const COVERED = registry.list().filter(runnable);
const NOT_COVERED = registry.list().filter((r) => !runnable(r));

describe('coverage', () => {
  test('every registry row is covered, except a row that cannot run in this build at all', () => {
    assert.ok(COVERED.length >= 14, `${COVERED.length} rows`);
    for (const row of NOT_COVERED) {
      const why = !registry.LOADERS[row.loader]?.runtime || ['unavailable', 'retired'].includes(row.status);
      assert.ok(why, row.id);
    }
    assert.ok(COVERED.some((r) => registry.capabilitiesFor(r.id).streaming), 'a streaming row is covered');
    assert.ok(COVERED.some((r) => registry.capabilitiesFor(r.id).recorded.batch > 1), 'a batched row is covered');
    assert.ok(COVERED.some((r) => r.id === 'webgpu-nemotron-streaming'), 'Nemotron is an ordinary row');
  });
});

/** `s` seconds of audio whose every sample carries the time it was recorded at: 0.05 + t / 1000. */
function timedAudio(s) {
  const a = new Float32Array(Math.round(s * SR));
  for (let i = 0; i < a.length; i++) a[i] = 0.05 + i / SR / 1000;
  return a;
}
const timeOf = (pcm, i = 0) => (pcm[i] - 0.05) * 1000;
const wordsBetween = (t0, t1) => {
  const out = [];
  for (let k = Math.ceil(t0 - 1e-6); k + 0.5 <= t1 + 1e-6; k++) out.push(k);
  return out;
};
const expected = (seconds) => Array.from({ length: Math.floor(seconds - 0.5) + 1 }, (_v, k) => `w${k}`).join(' ');

/** An offline model: one word per second it can hear (with times, when asked and when its loader gives them). */
function offlineFake(caps, trace) {
  const hear = (pcm, o) => {
    const t0 = timeOf(pcm);
    const ks = wordsBetween(t0, t0 + pcm.length / SR);
    const words = ks.map((k) => ({ text: `w${k}`, start_time: k - t0 + 0.1, end_time: k - t0 + 0.4 }));
    return { text: ks.map((k) => `w${k}`).join(' '), ...(o.words && caps.wordTimestamps ? { words } : {}) };
  };
  return {
    decode: async (pcm, o) => { trace.single.push(pcm.length / SR); return hear(pcm, o); },
    decodeBatch: async (windows, o) => { trace.batches.push(windows.length); return windows.map((w) => hear(w, o)); },
  };
}

/** A native streaming model: cumulative text of everything fed so far. */
function streamFake(trace) {
  let fed = 0;
  let open = false;
  return async (pcm, o) => {
    assert.strictEqual(o.start, trace.feeds.length === 0, 'only the first slice opens the stream');
    if (o.start) { open = true; fed = 0; trace.t0 = timeOf(pcm); }
    assert.ok(open, 'a stream is open');
    fed += pcm.length / SR;
    trace.feeds.push({ seconds: pcm.length / SR, start: o.start, end: o.end });
    if (o.end) open = false;
    return { text: wordsBetween(trace.t0, trace.t0 + fed).map((k) => `w${k}`).join(' ') };
  };
}

describe('Recorded: the time budget follows the registry\'s measured speed', () => {
  test('the longest recording (590 s) gets at least the time its row\'s measured speed needs', () => {
    const measured = COVERED.filter((r) => registry.capabilitiesFor(r.id).xRealtime !== null);
    assert.ok(measured.some((r) => r.id === 'webgpu-nemotron-streaming'), 'Nemotron has a measured speed');
    for (const row of measured) {
      const x = registry.capabilitiesFor(row.id).xRealtime;
      assert.ok(safetyTimeoutMs(590, x) >= (590 / x) * 1000, row.id);
    }
    // the old flat 8x gave a 590 s Nemotron recording under two minutes: the bug this closes
    assert.ok(safetyTimeoutMs(590, registry.capabilitiesFor('webgpu-nemotron-streaming').xRealtime) > 20 * 60_000);
  });
});

describe('Recorded: every row has a path', () => {
  for (const row of COVERED) {
    const caps = registry.capabilitiesFor(row.id);
    test(`${row.id} (${caps.streaming ? 'streaming' : 'offline'})`, async () => {
      for (const seconds of [6.6, 200]) {
        const trace = { single: [], batches: [], feeds: [] };
        const fake = offlineFake(caps, trace);
        const out = await transcribeRecording(timedAudio(seconds), caps, { ...fake, feed: streamFake(trace) });
        assert.strictEqual(out.text, expected(seconds), `${row.id}: ${seconds} s`);
        if (caps.streaming) {
          assert.strictEqual(recordedRoute(caps), 'stream');
          assert.deepStrictEqual([trace.single, trace.batches], [[], []], 'no windows for a streaming model');
          assert.ok(trace.feeds.length >= 1 && trace.feeds[0].start && trace.feeds.at(-1).end);
          assert.ok(trace.feeds.slice(0, -1).every((f) => !f.end && f.seconds <= STREAM_SLICE_S + 1e-6));
          assert.ok(trace.feeds.slice(1).every((f) => !f.start));
          assert.ok(Math.abs(trace.feeds.reduce((n, f) => n + f.seconds, 0) - seconds) < 1e-3, 'every sample is fed exactly once');
        } else {
          assert.strictEqual(recordedRoute(caps), 'windows');
          assert.strictEqual(trace.feeds.length, 0, 'an offline model is never streamed');
          const longest = Math.max(...trace.single, ...(trace.batches.length ? [caps.recorded.chunkS + 2 * caps.recorded.contextS] : []));
          assert.ok(longest <= Math.max(caps.recorded.singlePassMaxS, caps.recorded.chunkS + 2 * caps.recorded.contextS) + 1e-6, `${row.id}: a window is ${longest} s`);
          // Batching only where the row says so, and never more windows than it says.
          if (seconds > caps.recorded.singlePassMaxS && caps.recorded.batch > 1) {
            assert.ok(trace.batches.length > 0 && Math.max(...trace.batches) <= caps.recorded.batch, `${row.id}: batches ${trace.batches}`);
          } else {
            assert.deepStrictEqual(trace.batches, [], `${row.id} must not batch`);
          }
        }
      }
    });
  }

  test('only a row with `recorded.batch` is ever batched', () => {
    const batched = COVERED.filter((r) => registry.capabilitiesFor(r.id).recorded.batch > 1).map((r) => r.id);
    assert.deepStrictEqual(batched, ['webgpu-parakeet-redux']);
  });

  test('a streaming model with no stream to feed fails loudly instead of decoding it as windows', async () => {
    await assert.rejects(transcribeRecording(timedAudio(5), { streaming: true, recorded: null }, { decode: async () => ({ text: 'x' }) }), /streams/);
  });

  test('a server model (no row) takes the offline path with the default limits', async () => {
    const caps = registry.capabilitiesFor('some-server-model');
    const trace = { single: [], batches: [], feeds: [] };
    const out = await transcribeRecording(timedAudio(100), { streaming: caps.streaming, recorded: caps.recorded }, offlineFake(caps, trace));
    assert.strictEqual(out.text, expected(100));
  });
});

/** The live rig of live-session.test.mjs: spans of sound, every decode recorded. */
function liveRig({ cfg, sound, model }) {
  const calls = []; const views = [];
  const within = (i) => sound.some(([a, b]) => i >= a * SR && i < b * SR);
  const span = (from, to) => {
    const out = new Float32Array(Math.max(0, Math.round(to * SR) - Math.round(from * SR)));
    for (let i = 0; i < out.length; i++) { const at = Math.round(from * SR) + i; out[i] = within(at) ? 0.05 + at / SR / 1000 : 0; }
    return out;
  };
  let active = 0;
  const session = createLiveSession({
    cfg,
    readRaw: (a, b) => ({ pcm: span(a, b), rate: SR }),
    to16k: async (p) => p,
    vad: energyVad(),
    transcribe: async (pcm, c) => {
      assert.strictEqual(active++, 0, 'one decode at a time: Live never batches');
      calls.push({ seconds: pcm.length / SR, ...c });
      const reply = model(pcm, c);
      active--;
      return { ok: true, text: reply };
    },
    publish: (v) => views.push(v),
    onTerminal: () => {},
    log: () => {},
  });
  return {
    session, calls, views,
    async to(s) { for (let t = 1; t <= Math.round(s * 10); t++) { session.onAudio(t / 10); await settle(); } },
    stop: (s) => session.stop({ pcm16k: span(0, s) }),
  };
}

describe('Live: every row has a path', () => {
  // One word every half second of speech, 22 s of it with a short gap so the buffered path cuts.
  const sound = [[0, 9], [9.4, 22]];
  const loud = (t) => sound.some(([a, b]) => t >= a && t < b);
  const said = Array.from({ length: 44 }, (_v, k) => k).filter((k) => loud(k * 0.5 + 0.25));
  const all = said.map((k) => `w${k}`).join(' ');
  /** Offline: the words inside the buffer it was given. */
  const buffered = (pcm) => {
    const i0 = pcm.findIndex((v) => v > 0.01);
    if (i0 < 0) return '';
    const t0 = timeOf(pcm, i0) - i0 / SR;
    const t1 = t0 + pcm.length / SR;
    return said.filter((k) => k * 0.5 + 0.25 >= t0 && k * 0.5 + 0.25 < t1).map((k) => `w${k}`).join(' ');
  };
  /** Streaming: everything said in the audio fed so far (the stream starts with the recording). */
  const streaming = () => {
    let heard = 0;
    return (pcm) => { heard += pcm.length / SR; return said.filter((k) => k * 0.5 + 0.25 < heard).map((k) => `w${k}`).join(' '); };
  };

  for (const row of COVERED) {
    const caps = registry.capabilitiesFor(row.id);
    test(`${row.id} (${caps.streaming ? 'streaming' : 'offline'})`, async () => {
      const cfg = liveConfigFor(row.engine, { streaming: caps.streaming });
      assert.strictEqual(cfg.mode, caps.streaming ? 'stream' : 'buffered');
      const r = liveRig({ cfg, sound, model: caps.streaming ? streaming() : buffered });
      await r.to(23);
      const out = await r.stop(23);
      assert.strictEqual(out.text, all, row.id);
      assert.ok(r.calls.length > 5, 'it decoded while recording, not only at stop');
      if (caps.streaming) {
        assert.ok(r.calls.slice(0, -1).every((c) => c.seconds < 0.75), 'new audio only');
        assert.deepStrictEqual(r.calls.map((c) => c.seq), r.calls.map((_c, i) => i));
        assert.strictEqual(r.calls.at(-1).final, true);
        assert.ok(Math.abs(r.calls.reduce((n, c) => n + c.seconds, 0) - 23) < 0.1, 'every sample fed once');
      } else {
        assert.ok(r.calls.some((c) => c.seconds > 3), 'the open buffer is decoded again, not only the new audio');
        assert.ok(r.calls.every((c) => c.seconds <= 28.3));
      }
    });
  }
});

describe('footer: always one line, the same in Recorded and Live', () => {
  const names = registry.list().map((r) => ({ id: r.id, short: r.short, group: r.engine === 'local' ? 'cpu' : 'webgpu' }));
  for (const row of registry.list()) {
    test(row.id, () => {
      const line = footerLine({ rev: 1, engine: engineForModel(row.id), modelId: row.id, status: 'ready' }, names);
      assert.strictEqual(line.text, `Ready · ${row.short} · ${row.engine === 'local' ? 'CPU' : 'GPU'}`);
      assert.ok(!/\n/.test(line.text));
    });
  }

  test('the state word follows the existing state machine', () => {
    const rec = (over) => ({ rev: 1, engine: 'webgpu', modelId: 'webgpu-nemotron-streaming', status: 'ready', ...over });
    const word = (o) => footerLine(rec(o), names).text.split(' · ')[0];
    assert.deepStrictEqual([word({}), word({ status: 'loading' }), word({ status: 'failed' }), word({ status: 'unusable' }), word({ status: 'unknown' }),
      word({ status: 'downloading', progress: { pct: 40 } })], ['Ready', 'Loading', 'Failed', 'Unavailable', 'Starting', 'Downloading 40%']);
    assert.strictEqual(footerLine(rec({ engine: 'local', modelId: 'local-fast', status: 'unknown' }), names).text, 'Ready · Parakeet 110M · CPU');
  });
});
