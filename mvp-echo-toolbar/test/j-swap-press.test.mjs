/**
 * CaptureApp, two model choices and one GPU slot, run for real: a press that
 * needs the other GPU model records nothing, says so, asks main to swap, and
 * never waits. CPU presses and stop presses are never held up. Recorded audio is
 * raw PCM for CPU and GPU.
 */
import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert';
import { FakeWorker } from '../testkit/fake-worker.mjs';
import { mountCaptureApp, settle } from '../testkit/capture-app-harness.mjs';

let app;
afterEach(() => { app?.unmount(); app = undefined; });

const A = 'webgpu-parakeet-0.6b';
const B = 'webgpu-fluid-speech-mini';
const CPU = 'local-fast';
const rec = (over = {}) => ({
  rev: 1, engine: 'webgpu', modelId: A, status: 'ready', gpu: 'ok',
  recordedModelId: A, liveModelId: A, ...over,
});
const SWITCHING = 'Switching GPU model: not recording yet, press again shortly';

const gpuWorker = (text = 'gpu words') => () => {
  const w = new FakeWorker();
  const replies = { init: { type: 'ready' }, transcribe: { type: 'transcription-result', text, processingTime: 5 } };
  w.onPost = (msg) => { if (replies[msg.type]) setImmediate(() => w.emit(replies[msg.type])); };
  return w;
};

async function mount({ state, api = {}, worker = gpuWorker() } = {}) {
  const seen = { activated: [], started: 0, raw: 0, webm: 0, chunks: [], copied: [], stored: [] };
  app = await mountCaptureApp({
    worker,
    api: {
      activateModel: async (id) => { seen.activated.push(id); return { accepted: true }; },
      startRecording: () => { seen.started++; },
      copyToClipboard: async (t) => { seen.copied.push(t); return { success: true }; },
      liveTranscribeChunk: async (buf, opts) => {
        seen.chunks.push({ samples: buf.byteLength / 4, model: opts.model });
        return { success: true, text: 'cpu words', processingTime: 3 };
      },
      processAudio: async (_bytes, opts) => { seen.webm++; return { success: true, text: `webm ${opts.model}` }; },
      webgpuStoreTranscription: async (v) => { seen.stored.push(v); },
      ...api,
    },
  });
  app.audio.startRawRecording = async () => { seen.raw++; };
  app.audio.stopRawRecording = async () => ({ pcm: new Float32Array(32000).fill(0.2), sampleRate: 16000, diag: { mutedMs: 0 }, peak: 0.2, rms: 0.2 });
  app.audio.startRecording = async () => { seen.raw += 1000; };
  app.audio.stopRecording = async () => new ArrayBuffer(8);
  if (state) {
    await app.engineState(state);
    app.tray.length = 0;
  }
  return seen;
}
const said = () => app.tray.map((t) => t.detail);
const nothingRecorded = (seen) => {
  assert.strictEqual(seen.raw, 0, 'the mic was not opened');
  assert.strictEqual(seen.started, 0, 'main was not told a recording started');
};

describe('a press that needs the other GPU model', () => {
  const resident = rec({ modelId: B, liveModelId: B });

  test('records nothing, says so, and asks main to swap to the Recorded model', async () => {
    const seen = await mount({ state: resident });
    await app.toggle();
    nothingRecorded(seen);
    assert.deepStrictEqual(seen.activated, [A]);
    assert.ok(said().includes(SWITCHING), said().join('|'));
  });

  test('never hangs on a main that does not answer: the next press is handled, not "busy"', async () => {
    const seen = await mount({ state: resident, api: { activateModel: () => new Promise(() => {}) } });
    await app.toggle();
    app.tray.length = 0;
    await app.toggle();
    nothingRecorded(seen);
    assert.ok(!said().some((d) => /Still working|still starting/.test(d ?? '')), said().join('|'));
    assert.ok(!app.logged.some((l) => /Ignoring shortcut/.test(l)), 'neither press was dropped as busy');
    assert.strictEqual(app.logged.filter((l) => l.startsWith('CaptureApp: not recording — Switching GPU model')).length, 2);
  });

  test('while the swapped-in model loads, a press still says it is switching', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] }); // before mount: the tray revert captures setTimeout
    const seen = await mount({ state: resident, worker: () => new FakeWorker() }); // never answers
    await app.toggle();
    await app.engineState(rec({ rev: 2, status: 'loading', liveModelId: B }));
    t.mock.timers.tick(4_000); // the first press's message has reverted
    await settle();
    app.tray.length = 0;
    await app.toggle();
    nothingRecorded(seen);
    assert.ok(said().includes(SWITCHING), said().join('|'));
  });

  test('a press for the model being unloaded mid-swap also says so and records nothing', async () => {
    const seen = await mount({ worker: () => new FakeWorker() });
    await app.engineState(rec({ status: 'loading', modelId: B, liveModelId: B }));
    app.tray.length = 0;
    await app.toggle();
    nothingRecorded(seen);
    assert.ok(said().includes(SWITCHING), said().join('|'));
  });

  test('nothing records later by itself once the model is ready; the next press does', async () => {
    const seen = await mount({ state: resident });
    await app.toggle();
    await app.engineState(rec({ rev: 2, status: 'loading', liveModelId: B }));
    await app.engineState(rec({ rev: 3, status: 'ready', liveModelId: B }));
    nothingRecorded(seen);
    await app.toggle();
    assert.strictEqual(seen.raw, 1);
  });

  test('a refused swap that is not "busy" says why', async () => {
    await mount({ state: resident, api: { activateModel: async () => ({ accepted: false, code: 'NOT_INSTALLED', reason: 'not downloaded' }) } });
    await app.toggle();
    await settle();
    assert.ok(said().some((d) => /not downloaded/.test(d ?? '')), said().join('|'));
  });

  test('the live key asks for the Live model the same way, and records nothing', async () => {
    let liveToggle;
    const seen = await mount({
      state: rec({ liveModelId: B }),
      api: { onLiveShortcutToggle: (fn) => { liveToggle = fn; return () => {}; } },
    });
    liveToggle();
    await settle();
    nothingRecorded(seen);
    assert.deepStrictEqual(seen.activated, [B]);
    assert.ok(said().includes(SWITCHING), said().join('|'));
  });
});

describe('presses that are never held up by the GPU slot', () => {
  test('a CPU Recorded model records while the GPU model for Live is still loading', async () => {
    const seen = await mount({ worker: () => new FakeWorker() });
    await app.engineState(rec({ status: 'loading', recordedModelId: CPU }));
    await app.toggle();
    await app.toggle();
    await settle();
    assert.deepStrictEqual(seen.activated, []);
    assert.deepStrictEqual(seen.copied, ['cpu words']);
  });

  test('a stop press stops and delivers even when a swap arrived during the recording', async () => {
    const seen = await mount({ state: rec() });
    await app.toggle();
    await app.engineState(rec({ rev: 2, status: 'loading', modelId: B, liveModelId: B }));
    await app.toggle();
    await settle();
    assert.deepStrictEqual(seen.copied, ['gpu words']);
    assert.deepStrictEqual(seen.activated, []);
  });
});

describe('recorded audio is raw PCM', () => {
  test('CPU: the PCM goes to the CPU decode of the Recorded model, never webm, and the text is stored', async () => {
    const seen = await mount({ state: rec({ recordedModelId: CPU }) });
    await app.toggle();
    await app.toggle();
    await settle();
    assert.deepStrictEqual(seen.chunks, [{ samples: 32000, model: CPU }]);
    assert.strictEqual(seen.webm, 0);
    assert.deepStrictEqual(seen.copied, ['cpu words']);
    assert.strictEqual(seen.stored[0].model, CPU);
  });

  test('CPU: a failed window keeps the recording', async () => {
    const seen = await mount({
      state: rec({ recordedModelId: CPU }),
      api: { liveTranscribeChunk: async () => ({ success: false, error: 'sidecar died' }) },
    });
    await app.toggle();
    await app.toggle();
    await settle();
    assert.ok(app.kept.get()?.pcm, 'held for retry');
    assert.deepStrictEqual(seen.copied, []);
  });

  test('the limits main gives for the model are asked for', async () => {
    const asked = [];
    await mount({
      state: rec({ recordedModelId: CPU }),
      api: { liveSupport: async (id) => { asked.push(id); return { success: true, recorded: { singlePassMaxS: 90, chunkS: 30, contextS: 2 } }; } },
    });
    await app.toggle();
    await app.toggle();
    await settle();
    assert.deepStrictEqual(asked, [CPU]);
  });

  test('server: webm through processAudio, as before', async () => {
    const seen = await mount({ state: rec({ recordedModelId: 'srv-model' }) });
    await app.toggle();
    await app.toggle();
    await settle();
    assert.strictEqual(seen.webm, 1);
    assert.deepStrictEqual(seen.copied, ['webm srv-model']);
  });
});

test('retrying a Recorded GPU recording while the Live model is resident swaps back and keeps the audio', async () => {
  const seen = await mount({ state: rec({ modelId: B, liveModelId: B }) });
  app.kept.keep({ plan: { modelId: A }, language: 'en', durationSec: 2, mutedMs: 0, pcm: new Float32Array(32000).fill(0.2), sampleRate: 16000 });
  await app.retry();
  assert.deepStrictEqual(seen.activated, [A]);
  assert.ok(app.kept.get(), 'still held');
  assert.deepStrictEqual(seen.copied, []);
  assert.ok(said().includes(SWITCHING), said().join('|'));
});
