/** Drift audit 9 — CaptureApp's own wiring, run for real. */
import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert';
import { FakeWorker } from '../testkit/fake-worker.mjs';
import { mountCaptureApp, settle } from '../testkit/capture-app-harness.mjs';

let app;
afterEach(() => { app?.unmount(); app = undefined; });

const gpu = (over = {}) => ({ rev: 1, engine: 'webgpu', modelId: 'webgpu-parakeet-0.6b', status: 'loading', gpu: 'ok', ...over });
const CPU = { rev: 1, engine: 'local', modelId: 'local-fast', status: 'unknown', gpu: 'ok' };
const pcmJob = () => ({ plan: { modelId: 'webgpu-parakeet-0.6b' }, language: 'en', durationSec: 2, mutedMs: 0, pcm: new Float32Array(32000).fill(0.2), sampleRate: 16000 });
const webmJob = () => ({ plan: { modelId: 'local-fast' }, language: 'en', durationSec: 5, mutedMs: 0, webm: new Uint8Array([1, 2, 3]) });

const replying = (replies) => () => {
  const w = new FakeWorker();
  w.onPost = (msg) => { if (replies[msg.type]) setImmediate(() => w.emit(replies[msg.type])); };
  return w;
};

describe('capture stall recovery', () => {
  test('stays off in a mounted CaptureApp unless opted in', async () => {
    app = await mountCaptureApp();
    assert.strictEqual(app.audio.recoveryEnabled, false);
  });

  test('is on only with the stored opt-in', async () => {
    app = await mountCaptureApp({ stored: { 'mvp-echo:capture-recovery': 'on' } });
    assert.strictEqual(app.audio.recoveryEnabled, true);
  });
});

describe('a retry that cannot run says why', () => {
  const refused = async (state, worker) => {
    app = await mountCaptureApp({ worker });
    await app.engineState(state);
    app.kept.keep(pcmJob());
    app.tray.length = 0;
    await app.retry();
    assert.ok(app.kept.get(), 'the audio is still held');
    assert.ok(!app.tray.some((t) => t.state === 'processing'), 'the job was not run');
    return app.tray.map((t) => t.detail);
  };
  const failing = () => { throw new Error('no worker'); };

  test('in the cooldown after a failed load', async () => {
    const said = await refused(gpu(), failing);
    assert.ok(said.includes('GPU model not loaded: wait a few seconds, then retry'), said.join('|'));
  });

  test('with an unusable GPU', async () => {
    const said = await refused(gpu({ status: 'unusable', gpu: 'unusable' }), failing);
    assert.ok(said.includes('Cannot retry: GPU unavailable'), said.join('|'));
  });

  test('while a load really is running', async () => {
    const said = await refused(gpu(), () => new FakeWorker()); // never answers
    assert.ok(said.includes('Loading the GPU model: retry again shortly'), said.join('|'));
  });
});

describe('logs', () => {
  test('an init error is logged without its URLs or token', async () => {
    app = await mountCaptureApp({
      worker: () => { throw new Error('fetch http://127.0.0.1:1/SESSIONTOKEN/encoder.onnx failed'); },
    });
    await app.engineState(gpu());
    assert.ok(app.logged.some((l) => /CaptureApp: WebGPU orchestrator init failed: .*<url>/.test(l)), app.logged.join('\n'));
    assert.deepStrictEqual(app.logged.filter((l) => l.includes('SESSIONTOKEN')), []);
  });

  // Diagnostics are on in these (diag:enabled answers true), so console.log is
  // forwarded to main and diag lines are written: the widest the logging gets.
  const SPOKEN = 'zebra quartz dictated sentence';
  const assertNeverLogged = () => {
    assert.ok(app.logged.some((l) => l.startsWith('debug:renderer-log')), 'logging was captured');
    assert.deepStrictEqual(app.logged.filter((l) => /zebra|quartz/.test(l)), []);
  };

  for (const copied of [true, false]) {
    test(`dictated text is not logged: GPU path, copy ${copied ? 'verified' : 'failed'}`, async () => {
      const seen = [];
      app = await mountCaptureApp({
        worker: replying({ init: { type: 'ready' }, transcribe: { type: 'transcription-result', text: SPOKEN, processingTime: 5 } }),
        api: { copyToClipboard: async (t) => { seen.push(t); return { success: copied }; } },
      });
      await app.engineState(gpu());
      app.kept.keep(pcmJob());
      await app.retry();
      assert.deepStrictEqual(seen, [SPOKEN], 'the text really went through');
      assertNeverLogged();
    });
  }

  test('dictated text is not logged: a recording from hotkey to clipboard (engine path)', async () => {
    const seen = [];
    app = await mountCaptureApp({
      api: {
        processAudio: async () => ({ success: true, text: SPOKEN, processingTime: 5 }),
        copyToClipboard: async (t) => { seen.push(t); return { success: true }; },
      },
    });
    app.audio.startRecording = async () => {};
    app.audio.stopRecording = async () => new ArrayBuffer(8);
    await app.engineState(CPU);
    await app.toggle();
    await app.toggle();
    await settle();
    assert.deepStrictEqual(seen, [SPOKEN]);
    assertNeverLogged();
  });

  test('dictated text is not logged: a recording from hotkey to clipboard (GPU path)', async () => {
    const seen = [];
    app = await mountCaptureApp({
      worker: replying({ init: { type: 'ready' }, transcribe: { type: 'transcription-result', text: SPOKEN, processingTime: 5 } }),
      api: { copyToClipboard: async (t) => { seen.push(t); return { success: true }; } },
    });
    app.audio.startRawRecording = async () => {};
    app.audio.stopRawRecording = async () => ({ pcm: pcmJob().pcm, sampleRate: 16000, diag: { mutedMs: 0 }, peak: 0.2, rms: 0.2 });
    await app.engineState(gpu());
    await app.engineState(gpu({ rev: 2, status: 'ready' }));
    await app.toggle();
    await app.toggle();
    await settle();
    assert.deepStrictEqual(seen, [SPOKEN]);
    assertNeverLogged();
  });

  test('dictated text is not logged: an engine reply that failed with text in it', async () => {
    app = await mountCaptureApp({ api: { processAudio: async () => ({ success: false, error: 'server error', text: SPOKEN }) } });
    app.kept.keep(webmJob());
    await app.retry();
    assertNeverLogged();
  });
});

describe('mic lost mid-recording', () => {
  const lose = async (switchesOff, seconds = 5) => {
    const seen = { copied: [], transcribed: 0 };
    app = await mountCaptureApp({
      api: {
        switchesOff,
        processAudio: async () => { seen.transcribed++; return { success: true, text: 'words' }; },
        copyToClipboard: async (t) => { seen.copied.push(t); return { success: true }; },
      },
    });
    app.audio.startRecording = async () => {};
    app.audio.stopRecording = async () => new ArrayBuffer(8);
    app.audio.capturedSeconds = () => seconds;
    await app.engineState(CPU);
    await app.toggle();
    app.tray.length = 0;
    app.audio.onCaptureLost('track ended');
    await settle();
    return seen;
  };

  test('micSalvage on: what was captured is transcribed and copied', async () => {
    const seen = await lose([]);
    assert.deepStrictEqual(seen.copied, ['words']);
    assert.strictEqual(app.kept.get(), null);
  });

  test('micSalvage off: the audio is held for retry; nothing is transcribed or copied', async () => {
    const seen = await lose(['micSalvage']);
    assert.deepStrictEqual(seen, { copied: [], transcribed: 0 });
    assert.strictEqual(app.kept.get()?.webm.byteLength, 8);
    assert.ok(app.tray.some((t) => /Mic disconnected\. Recording kept/.test(t.detail)), JSON.stringify(app.tray));
    await app.retry();
    assert.deepStrictEqual(seen.copied, ['words'], 'only when asked');
  });
});

describe('gpuLossReload: a recording that finds the model gone', () => {
  const stopWithoutModel = async (switchesOff) => {
    let spawned = 0;
    app = await mountCaptureApp({
      api: { switchesOff },
      worker: () => {
        spawned++;
        const w = new FakeWorker();
        w.onPost = (m) => { if (m.type === 'init') setImmediate(() => w.emit({ type: 'ready' })); };
        return w;
      },
    });
    app.audio.startRawRecording = async () => {};
    app.audio.stopRawRecording = async () => ({ pcm: pcmJob().pcm, sampleRate: 16000, diag: { mutedMs: 0 }, peak: 0.2, rms: 0.2 });
    await app.engineState(gpu());
    await app.engineState(gpu({ rev: 2, status: 'ready' }));
    await app.toggle();
    app.orchestrator.abort();
    await app.toggle();
    await settle();
    assert.ok(app.kept.get(), 'the audio is held either way');
    return spawned;
  };

  test('on: the model is loaded again at once', async () => {
    assert.strictEqual(await stopWithoutModel([]), 2);
  });

  test('off: it waits for the next press', async () => {
    assert.strictEqual(await stopWithoutModel(['gpuLossReload']), 1);
  });
});
