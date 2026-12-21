/**
 * CW-04, CW-05 / EN-07, CW-09, EN-11 (renderer half): what happens to a
 * recording after the stop. It is delivered, or it is kept (one, in memory).
 */
import { test, describe } from 'node:test';
import assert from 'node:assert';

const m = await import('../app/renderer/app/recording-job.ts');

const GPU = { mode: 'raw-pcm', modelId: 'webgpu-parakeet-0.6b' };
const REMOTE = { mode: 'webm', modelId: 'gpu-english' };
const never = () => new Promise(() => {});
const flush = () => new Promise((r) => setImmediate(r));

const speech = (samples) => new Float32Array(samples).fill(0.2);
// Mostly silence: trimming leaves under 0.3s, so trimSilence returns THE SAME array.
const faint = () => new Float32Array(32000);
const pcmJob = (pcm = speech(32000)) => ({ plan: GPU, language: 'en', durationSec: pcm.length / 16000, mutedMs: 0, pcm, sampleRate: 16000 });
const webmJob = (durationSec = 5) => ({ plan: REMOTE, language: 'de', durationSec, mutedMs: 0, webm: new Uint8Array([1, 2, 3]) });

function rig(over = {}) {
  const changes = [];
  const kept = m.createKeptRecording({ onChange: (v) => changes.push(v) });
  let stale = false;
  const calls = { pcm: [], audio: [], copied: [], timeouts: 0 };
  const deps = {
    kept,
    isStale: () => stale,
    isOrchestratorReady: () => true,
    transcribePcm: async (pcm) => {
      calls.pcm.push(pcm.length);
      structuredClone(pcm.buffer, { transfer: [pcm.buffer] }); // what the worker transfer does
      return { text: 'hello', processingTime: 1 };
    },
    processAudio: async (bytes, opts) => { calls.audio.push([bytes, opts]); return { success: true, text: 'hallo' }; },
    copyToClipboard: async (t) => { calls.copied.push(t); return { success: true }; },
    onTimeout: () => { calls.timeouts++; stale = true; },
    ...over,
  };
  return { deps, kept, changes, calls };
}

describe('CW-04 — the stop route is the one frozen at start', () => {
  test('a raw recording is collected as PCM whatever the GPU is doing now', async () => {
    let webmStops = 0;
    const job = await m.collectRecording({
      wasRawPcm: true,
      plan: GPU,
      language: 'en',
      elapsedSec: 30,
      stopRaw: async () => ({ pcm: speech(16000), sampleRate: 16000, diag: { mutedMs: 7 } }),
      stopWebm: async () => { webmStops++; return new ArrayBuffer(0); },
      webmMutedMs: () => 0,
    });
    assert.strictEqual(webmStops, 0);
    assert.strictEqual(job.pcm.length, 16000);
    assert.strictEqual(job.mutedMs, 7);
    assert.strictEqual(job.durationSec, 1);
  });

  test('GPU gone at stop: the audio is kept, not dropped', async () => {
    const { deps, kept, calls } = rig({ isOrchestratorReady: () => false });
    const job = pcmJob();
    const out = await m.runRecordingJob(job, deps);
    assert.strictEqual(out.status, 'not-ready');
    assert.strictEqual(kept.get(), job);
    assert.deepStrictEqual(calls.audio, [], 'never rerouted to another engine');
  });
});

describe('EN-11 / MP-17 — audio crosses IPC as a typed array', () => {
  test('processAudio is given a Uint8Array', async () => {
    const job = await m.collectRecording({
      wasRawPcm: false, plan: REMOTE, language: 'en', elapsedSec: 4,
      stopRaw: never,
      stopWebm: async () => new Uint8Array([9, 8, 7]).buffer,
      webmMutedMs: () => 0,
    });
    const { deps, calls } = rig();
    await m.runRecordingJob(job, deps);
    assert.ok(calls.audio[0][0] instanceof Uint8Array);
    assert.deepStrictEqual([...calls.audio[0][0]], [9, 8, 7]);
  });

  test('an empty capture is no recording at all', async () => {
    const job = await m.collectRecording({
      wasRawPcm: false, plan: REMOTE, language: 'en', elapsedSec: 1,
      stopRaw: never, stopWebm: async () => new ArrayBuffer(0), webmMutedMs: () => 0,
    });
    assert.strictEqual(job, null);
  });
});

describe('CW-05 / EN-07 — a failed transcription keeps the recording', () => {
  test('GPU throws: kept whole, even when trimming hands back the array being transferred', async () => {
    const { deps, kept, changes } = rig();
    const inner = deps.transcribePcm;
    deps.transcribePcm = async (pcm, rate) => { await inner(pcm, rate); throw new Error('device lost'); };
    const out = await m.runRecordingJob(pcmJob(faint()), deps);
    assert.strictEqual(out.status, 'failed');
    assert.strictEqual(kept.get().pcm.length, 32000);
    assert.deepStrictEqual(changes, [true]);
  });

  test('engine reports success:false: kept', async () => {
    const { deps, kept } = rig({ processAudio: async () => ({ success: false, error: 'offline' }) });
    const out = await m.runRecordingJob(webmJob(), deps);
    assert.deepStrictEqual([out.status, out.reason], ['failed', 'offline']);
    assert.ok(kept.get().webm.length);
  });

  test('clipboard not verified: kept; a verified delivery clears it', async () => {
    const { deps, kept, changes } = rig();
    deps.copyToClipboard = async () => ({ success: false });
    assert.strictEqual((await m.runRecordingJob(webmJob(), deps)).status, 'copy-failed');
    assert.ok(kept.get());
    deps.copyToClipboard = async () => ({ success: true });
    assert.strictEqual((await m.runRecordingJob(kept.get(), deps)).status, 'delivered');
    assert.strictEqual(kept.get(), null);
    assert.deepStrictEqual(changes, [true, false]);
  });

  test('a retry goes to the model the recording was planned for', async () => {
    const { deps, kept, calls } = rig({ processAudio: async () => ({ success: false, error: 'x' }) });
    await m.runRecordingJob(webmJob(), deps);
    deps.processAudio = async (bytes, opts) => { calls.audio.push([bytes, opts]); return { success: true, text: 'ok' }; };
    await m.runRecordingJob(kept.get(), deps);
    assert.deepStrictEqual(calls.audio.at(-1)[1], { model: 'gpu-english', language: 'de' });
  });

  test('delivering a different recording leaves the kept failed one alone', async () => {
    const { deps, kept, changes } = rig();
    const failed = webmJob();
    kept.keep(failed);
    assert.strictEqual((await m.runRecordingJob(webmJob(), deps)).status, 'delivered');
    assert.strictEqual(kept.get(), failed);
    assert.deepStrictEqual(changes, [true]);
  });

  test('at most one is held: a newer failure replaces it', () => {
    const { kept, changes } = rig();
    const a = webmJob();
    const b = webmJob();
    kept.keep(a);
    kept.keep(b);
    assert.strictEqual(kept.get(), b);
    assert.deepStrictEqual(changes, [true]);
  });

  test('it expires after the TTL, and the TTL restarts on replacement', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { kept, changes } = rig();
    kept.keep(webmJob());
    t.mock.timers.tick(m.KEPT_RECORDING_TTL_MS - 1000);
    kept.keep(webmJob());
    t.mock.timers.tick(m.KEPT_RECORDING_TTL_MS - 1);
    assert.ok(kept.get());
    t.mock.timers.tick(1);
    assert.strictEqual(kept.get(), null);
    assert.deepStrictEqual(changes, [true, false]);
  });

  test('the safety timeout scales with length and is never under 60s', () => {
    assert.strictEqual(m.safetyTimeoutMs(5), 60_000);
    assert.strictEqual(m.safetyTimeoutMs(240), 60_000);
    assert.strictEqual(m.safetyTimeoutMs(590), 103_750);
  });

  test('the budget follows the model\'s MEASURED speed (registry), not a flat 8x: a 3x model gets 3x the time', () => {
    assert.strictEqual(m.safetyTimeoutMs(590, 8), m.safetyTimeoutMs(590));
    // 0.46x real time (Nemotron on CPU/WASM): 590 s of audio needs about 1283 s, plus the 30 s allowance
    assert.strictEqual(m.safetyTimeoutMs(590, 0.46), Math.round(30_000 + 590_000 / 0.46));
    for (const x of [0.46, 1, 3, 8, 50]) {
      for (const d of [5, 150, 240, 590]) assert.ok(m.safetyTimeoutMs(d, x) >= (d / x) * 1000, `${d} s at ${x}x`);
    }
    assert.strictEqual(m.safetyTimeoutMs(100, 0), m.safetyTimeoutMs(100), 'a missing or nonsense figure means the default');
    assert.strictEqual(m.safetyTimeoutMs(100, Number.NaN), m.safetyTimeoutMs(100));
  });

  test('runRecordingJob gives the job the budget of its own model', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let release;
    const { deps, calls } = rig({ xRealtime: 0.46, transcribePcm: () => new Promise((r) => { release = r; }) });
    const job = pcmJob(speech(16000 * 300));
    const run = m.runRecordingJob(job, deps);
    await flush();
    t.mock.timers.tick(m.safetyTimeoutMs(300, 0.46) - 1);
    assert.strictEqual(calls.timeouts, 0, 'a 5-minute recording at 0.46x is still being decoded');
    t.mock.timers.tick(1);
    assert.strictEqual(calls.timeouts, 1);
    release({ text: 'late' });
    assert.strictEqual((await run).status, 'stale');
  });

  test('a 10-minute recording is not abandoned at 60s; when it is, it is kept and a late result is dropped', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let release;
    const { deps, kept, calls } = rig({ processAudio: () => new Promise((r) => { release = r; }) });
    const job = webmJob(590);
    const run = m.runRecordingJob(job, deps);
    t.mock.timers.tick(60_000);
    assert.strictEqual(calls.timeouts, 0);
    t.mock.timers.tick(43_750);
    assert.strictEqual(calls.timeouts, 1);
    assert.strictEqual(kept.get(), job);
    release({ success: true, text: 'late' });
    assert.strictEqual((await run).status, 'stale');
    assert.deepStrictEqual(calls.copied, [], 'no late clipboard write');
    assert.strictEqual(kept.get(), job);
    await flush();
  });

  test('an empty result is not a failure and keeps nothing', async () => {
    const { deps, kept, calls } = rig({
      transcribePcm: async (pcm) => { calls.pcm.push(pcm.length); structuredClone(pcm.buffer, { transfer: [pcm.buffer] }); return { text: ' ', processingTime: 1 }; },
    });
    const out = await m.runRecordingJob(pcmJob(faint()), deps);
    assert.strictEqual(out.status, 'empty');
    assert.deepStrictEqual(calls.pcm, [32000, 32000], 'retried once, with intact audio');
    assert.strictEqual(kept.get(), null);
  });

  test('retry is refused while anything else is in flight', () => {
    const idle = { recording: false, starting: false, processing: false };
    assert.strictEqual(m.canRetry(idle), true);
    for (const key of Object.keys(idle)) assert.strictEqual(m.canRetry({ ...idle, [key]: true }), false, key);
  });
});

describe('CW-04 — a dispose request waits for the recording in flight', () => {
  const rigDispose = () => {
    const s = { busy: false, loading: false, onGpu: false, disposed: 0 };
    const d = m.createDeferredDispose({
      isBusy: () => s.busy, isLoading: () => s.loading, stillWantsGpu: () => s.onGpu,
      dispose: () => { s.disposed++; },
    });
    return { s, d };
  };

  test('deferred while busy, applied once idle', () => {
    const { s, d } = rigDispose();
    s.busy = true;
    d.request();
    d.flush();
    assert.strictEqual(s.disposed, 0);
    s.busy = false;
    d.flush();
    d.flush();
    assert.strictEqual(s.disposed, 1);
  });

  test('dropped if the user is back on the GPU by then', () => {
    const { s, d } = rigDispose();
    s.busy = true;
    d.request();
    s.busy = false;
    s.onGpu = true;
    d.flush();
    assert.strictEqual(s.disposed, 0);
  });

  test('idle disposes at once; a download in flight is left alone', () => {
    const { s, d } = rigDispose();
    s.loading = true;
    d.request();
    assert.strictEqual(s.disposed, 0);
    s.loading = false;
    d.request();
    assert.strictEqual(s.disposed, 1);
  });
});

describe('CW-09 — mic loss and mute', () => {
  test('more than ~2s captured is salvaged, less is aborted', () => {
    assert.strictEqual(m.shouldSalvage(1.9), false);
    assert.strictEqual(m.shouldSalvage(2.1), true);
    assert.strictEqual(m.shouldSalvage(270), true);
  });

  test('an empty result from a mostly muted recording is reported as muted', () => {
    assert.strictEqual(m.emptyReason(3000, 10), 'muted');
    assert.strictEqual(m.emptyReason(1500, 10), 'no-speech');
    assert.strictEqual(m.emptyReason(0, 0), 'no-speech');
  });
});
