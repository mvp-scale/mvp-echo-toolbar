/** Drift audit 9 — CaptureApp's own wiring, run for real. */
import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert';
import { FakeWorker } from '../testkit/fake-worker.mjs';
import { mountCaptureApp, settle } from '../testkit/capture-app-harness.mjs';

let app;
afterEach(() => { app?.unmount(); app = undefined; });

const gpu = (over = {}) => ({ rev: 1, engine: 'webgpu', modelId: 'webgpu-parakeet-0.6b', status: 'loading', gpu: 'ok', ...over });
const CPU = { rev: 1, engine: 'local', modelId: 'local-fast', status: 'unknown', gpu: 'ok' };
/** A server model: the one path that still records webm. */
const SERVER = { rev: 1, engine: 'remote', modelId: 'server-model', status: 'unknown', gpu: 'ok' };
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

  test('dictated text is not logged: a recording from hotkey to clipboard (server webm path)', async () => {
    const seen = [];
    app = await mountCaptureApp({
      api: {
        processAudio: async () => ({ success: true, text: SPOKEN, processingTime: 5 }),
        copyToClipboard: async (t) => { seen.push(t); return { success: true }; },
      },
    });
    app.audio.startRecording = async () => {};
    app.audio.stopRecording = async () => new ArrayBuffer(8);
    await app.engineState(SERVER);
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
    await app.engineState(SERVER);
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

describe('the model store is the only source (WP5)', () => {
  const ENSURED = { success: true, urls: { encoderUrl: 'http://127.0.0.1:1/T/e', decoderUrl: 'http://127.0.0.1:1/T/d', tokenizerUrl: 'http://127.0.0.1:1/T/t' }, filenames: { encoder: 'e', decoder: 'd' } };

  /** Mount with a store answer; every call main would see is recorded. */
  async function mountWith({ ensure = async () => ENSURED, modelStoreEnabled = true, replies = { init: { type: 'ready' } } } = {}) {
    const seen = { ensure: [], ready: [], failed: [], loaded: [], workers: [] };
    const worker = () => {
      const w = new FakeWorker();
      w.onPost = (msg) => { if (replies[msg.type]) setImmediate(() => w.emit(replies[msg.type])); };
      seen.workers.push(w);
      return w;
    };
    app = await mountCaptureApp({
      worker,
      api: { modelStoreEnabled },
      ipc: {
        'model:ensure': async (...args) => { seen.ensure.push(args); return ensure(...args); },
        'webgpu:model-ready': async (r) => { seen.ready.push(r); },
        'webgpu:model-failed': async (f) => { seen.failed.push(f); },
        'webgpu:model-loaded': async (l) => { seen.loaded.push(l); },
      },
    });
    return seen;
  }
  const initsOf = (seen) => seen.workers.flatMap((w) => w.posted.filter((m) => m.type === 'init'));

  test('the wasm fallback (no WebGPU adapter) asks the store too, and loads the spec it gets', async () => {
    const seen = await mountWith();
    await app.engineState(gpu());
    assert.deepStrictEqual(seen.ensure, [['fp32', 'webgpu-parakeet-0.6b']]);
    const [init] = initsOf(seen);
    assert.strictEqual(init.backend, 'wasm');
    assert.deepStrictEqual(init.spec.urls, ENSURED.urls);
    assert.strictEqual(init.spec.modelId, 'webgpu-parakeet-0.6b');
    assert.strictEqual(init.spec.loader, 'parakeet-js');
  });

  test('model-ready is {ready, modelId}, never a bare boolean', async () => {
    const seen = await mountWith();
    await app.engineState(gpu());
    assert.ok(seen.ready.length > 0);
    for (const r of seen.ready) {
      assert.strictEqual(typeof r, 'object');
      assert.strictEqual(typeof r.ready, 'boolean');
      assert.strictEqual(r.modelId, 'webgpu-parakeet-0.6b');
    }
    assert.strictEqual(seen.ready.at(-1).ready, true);
  });

  test('a store failure is a visible failed state with its reason, and no worker ever loads from the hub', async () => {
    const seen = await mountWith({ ensure: async () => ({ success: false, error: 'HTTP 404 for the model' }) });
    await app.engineState(gpu());
    assert.deepStrictEqual(initsOf(seen), [], 'nothing was sent to a worker');
    assert.strictEqual(seen.failed.length, 1);
    const [f] = seen.failed;
    assert.strictEqual(f.modelId, 'webgpu-parakeet-0.6b');
    assert.strictEqual(f.kind, 'transport');
    assert.strictEqual(f.phase, 'fetch');
    assert.match(f.message, /HTTP 404 for the model/);
    assert.ok(!app.logged.some((l) => /falling back to hub/i.test(l)));
  });

  test('a store that cannot answer is the same: failed, reason given, no hub', async () => {
    const seen = await mountWith({ ensure: async () => undefined });
    await app.engineState(gpu());
    assert.deepStrictEqual(initsOf(seen), []);
    assert.match(seen.failed[0].message, /local model store unavailable/);
  });

  test('a loader that cannot run the model reports phase loader, kind unknown, with its code', async () => {
    const seen = await mountWith({ ensure: async () => ({ success: false, error: 'unavailable: needs a runtime', code: 'loader-unavailable' }) });
    await app.engineState(gpu());
    assert.deepStrictEqual(initsOf(seen), []);
    assert.deepStrictEqual([seen.failed[0].phase, seen.failed[0].kind, seen.failed[0].code], ['loader', 'unknown', 'loader-unavailable']);
  });

  test('a worker-side refusal arrives as a failure carrying the worker\'s code', async () => {
    const seen = await mountWith({ replies: { init: { type: 'error', message: 'unavailable: nope', phase: 'loader', code: 'loader-unavailable' } } });
    await app.engineState(gpu());
    assert.strictEqual(seen.failed.length, 1);
    assert.deepStrictEqual([seen.failed[0].phase, seen.failed[0].kind, seen.failed[0].code], ['loader', 'unknown', 'loader-unavailable']);
  });

  test('--no-model-store is the explicit debug switch: no store call, and no spec for the worker', async () => {
    const seen = await mountWith({ modelStoreEnabled: false });
    await app.engineState(gpu());
    assert.deepStrictEqual(seen.ensure, []);
    const [init] = initsOf(seen);
    assert.ok(init, 'it still loads');
    assert.ok(!('spec' in init) && init.urls === undefined);
  });

  describe('with a WebGPU adapter', () => {
    const had = Object.getOwnPropertyDescriptor(globalThis.navigator, 'gpu');
    const adapter = { features: new Set(['shader-f16']) };
    const stub = () => Object.defineProperty(globalThis.navigator, 'gpu', { configurable: true, value: { requestAdapter: async () => adapter } });
    const restore = () => { if (had) Object.defineProperty(globalThis.navigator, 'gpu', had); else delete globalThis.navigator.gpu; };

    test('model-loaded names the model, the variant and the disk', async () => {
      stub();
      try {
        const seen = await mountWith();
        await app.engineState(gpu());
        assert.deepStrictEqual(seen.ensure, [['fp16', 'webgpu-parakeet-0.6b']]);
        assert.deepStrictEqual(seen.loaded, [{ variant: 'fp16', source: 'disk', modelId: 'webgpu-parakeet-0.6b' }]);
      } finally { restore(); }
    });

    test('selecting another GPU model releases the loaded one and loads the new one', async () => {
      stub();
      try {
        const seen = await mountWith({ ensure: async (_v, id) => ({ ...ENSURED, spec: { modelId: id, loader: 'parakeet-js', urls: ENSURED.urls } }) });
        await app.engineState(gpu());
        assert.strictEqual(app.orchestrator.getModelId(), 'webgpu-parakeet-0.6b');
        await app.engineState(gpu({ rev: 2, modelId: 'webgpu-other', status: 'unknown' }));
        const names = initsOf(seen).map((m) => m.spec.modelId);
        assert.deepStrictEqual(names, ['webgpu-parakeet-0.6b', 'webgpu-other']);
        assert.strictEqual(seen.workers[0].terminated, true);
        assert.strictEqual(app.orchestrator.getModelId(), 'webgpu-other');
      } finally { restore(); }
    });

    test('S3: switching models during a recording does not claim the old model is ready for the new one, and the new one loads when the recording ends', async () => {
      stub();
      try {
        const seen = await mountWith({
          ensure: async (_v, id) => ({ ...ENSURED, spec: { modelId: id, loader: 'parakeet-js', urls: ENSURED.urls } }),
          replies: { init: { type: 'ready' }, transcribe: { type: 'transcription-result', text: 'x', processingTime: 5 } },
        });
        app.audio.startRawRecording = async () => {};
        app.audio.stopRawRecording = async () => ({ pcm: pcmJob().pcm, sampleRate: 16000, diag: { mutedMs: 0 }, peak: 0.2, rms: 0.2 });
        await app.engineState(gpu());
        await app.engineState(gpu({ rev: 2, status: 'ready' }));
        await app.toggle(); // recording on model A
        const before = seen.ready.length;
        await app.engineState(gpu({ rev: 3, modelId: 'webgpu-other', status: 'unknown' }));
        assert.strictEqual(app.orchestrator.getModelId(), 'webgpu-parakeet-0.6b', 'the session keeps its model while it runs');
        const claims = seen.ready.slice(before).filter((r) => r.ready === true && r.modelId === 'webgpu-parakeet-0.6b');
        assert.deepStrictEqual(claims, [], 'main must never be told the old model is ready while the new one is selected');
        await app.toggle(); // stop; the recording is done
        await settle();
        assert.strictEqual(app.orchestrator.getModelId(), 'webgpu-other', 'idle again: the selected model is loaded, not the old one');
        assert.strictEqual(seen.workers[0].terminated, true);
      } finally { restore(); }
    });
  });
});

// ── webgpu:load {modelId, jobId} (switching plan, work item 5) ──

describe('webgpu:load: main asks the capture window for exactly one model', () => {
  const ENSURED = (id) => ({ success: true, spec: { modelId: id, loader: 'parakeet-js', urls: { encoderUrl: 'http://127.0.0.1:1/T/e', decoderUrl: 'http://127.0.0.1:1/T/d', tokenizerUrl: 'http://127.0.0.1:1/T/t' } } });
  const had = Object.getOwnPropertyDescriptor(globalThis.navigator, 'gpu');
  const adapter = { features: new Set(['shader-f16']) };
  const stubGpu = () => Object.defineProperty(globalThis.navigator, 'gpu', { configurable: true, value: { requestAdapter: async () => adapter } });
  const restoreGpu = () => { if (had) Object.defineProperty(globalThis.navigator, 'gpu', had); else delete globalThis.navigator.gpu; };
  afterEach(restoreGpu);

  /** `replies(id)` says how a worker answers init for the model it is asked to load. */
  async function mountLoading({ replies = () => ({ type: 'ready' }), mountState = null } = {}) {
    const seen = { ensure: [], ready: [], failed: [], inits: [], workers: [] };
    let load;
    const worker = () => {
      const w = new FakeWorker();
      w.onPost = (msg) => {
        if (msg.type === 'init') {
          seen.inits.push(msg.spec?.modelId);
          const answer = replies(msg.spec?.modelId);
          if (answer) setImmediate(() => w.emit(answer));
        }
        if (msg.type === 'transcribe') setImmediate(() => w.emit({ type: 'transcription-result', text: 'x', processingTime: 5 }));
      };
      seen.workers.push(w);
      return w;
    };
    app = await mountCaptureApp({
      worker,
      api: { modelStoreEnabled: true, onWebgpuInitOrchestrator: () => () => {}, onWebgpuLoad: (fn) => { load = fn; return () => {}; } },
      ipc: {
        'model:ensure': async (variant, id) => { seen.ensure.push([variant, id]); return ENSURED(id); },
        'webgpu:model-ready': async (r) => { seen.ready.push(r); },
        'webgpu:model-failed': async (f) => { seen.failed.push(f); },
        'webgpu:model-loaded': async () => {},
      },
    });
    if (mountState) await app.engineState(mountState);
    const request = async (modelId, jobId = 1) => { load({ modelId, jobId }); await settle(); };
    return { seen, request };
  }
  const readyFor = (seen, id) => seen.ready.filter((r) => r.ready === true && r.modelId === id);

  test('the window listens for it', async () => {
    const { request, seen } = await mountLoading();
    await request('webgpu-b');
    assert.deepStrictEqual(seen.inits, ['webgpu-b']);
  });

  test('CPU active: the requested GPU model loads and stays loaded (the selection is not GPU yet), asking the store for THAT id', async () => {
    const { request, seen } = await mountLoading({ mountState: CPU });
    await request('webgpu-b');
    assert.deepStrictEqual(seen.ensure.map((e) => e[1]), ['webgpu-b']);
    assert.strictEqual(app.orchestrator.getModelId(), 'webgpu-b');
    assert.strictEqual(readyFor(seen, 'webgpu-b').length, 1);
    assert.strictEqual(seen.workers[0].terminated, false, 'not released as "no longer wanted"');
  });

  test('GPU active on A: A is released, B loads, and only B is reported ready', async () => {
    const { request, seen } = await mountLoading({ mountState: gpu({ modelId: 'webgpu-a' }) });
    assert.strictEqual(app.orchestrator.getModelId(), 'webgpu-a');
    await request('webgpu-b');
    assert.strictEqual(app.orchestrator.getModelId(), 'webgpu-b');
    assert.strictEqual(seen.workers[0].terminated, true);
    assert.strictEqual(readyFor(seen, 'webgpu-b').length, 1);
    assert.ok(seen.ready.some((r) => r.ready === false), 'A was reported released');
  });

  test('main still naming the old active model does not make the loaded one stale, and does not re-init the old one', async () => {
    const { request, seen } = await mountLoading({ mountState: gpu({ modelId: 'webgpu-a' }) });
    await request('webgpu-b');
    await app.engineState(gpu({ rev: 5, modelId: 'webgpu-a', status: 'unknown' }));
    await app.engineState(gpu({ rev: 6, modelId: 'webgpu-a', status: 'loading' }));
    assert.strictEqual(app.orchestrator.getModelId(), 'webgpu-b');
    assert.deepStrictEqual(seen.inits, ['webgpu-a', 'webgpu-b']);
    await app.engineState(gpu({ rev: 7, modelId: 'webgpu-b', status: 'ready' }));
    assert.strictEqual(app.orchestrator.getModelId(), 'webgpu-b', 'the commit changes nothing here');
    assert.deepStrictEqual(seen.inits, ['webgpu-a', 'webgpu-b']);
  });

  test('already loaded: ready at once, with no second load', async () => {
    const { request, seen } = await mountLoading({ mountState: gpu({ modelId: 'webgpu-a' }) });
    const before = seen.inits.length;
    await request('webgpu-a');
    assert.strictEqual(seen.inits.length, before);
    assert.deepStrictEqual(seen.ready.at(-1), { ready: true, modelId: 'webgpu-a' });
  });

  test('busy: a recording on A answers failed "busy" for B and A keeps serving', async () => {
    const { request, seen } = await mountLoading({
      mountState: gpu({ modelId: 'webgpu-a' }),
    });
    app.audio.startRawRecording = async () => {};
    await app.engineState(gpu({ rev: 2, modelId: 'webgpu-a', status: 'ready' }));
    await app.toggle(); // recording
    await request('webgpu-b');
    assert.deepStrictEqual(seen.failed.at(-1)?.modelId, 'webgpu-b');
    assert.strictEqual(seen.failed.at(-1)?.message, 'busy');
    assert.strictEqual(seen.failed.at(-1)?.code, 'busy');
    assert.strictEqual(app.orchestrator.getModelId(), 'webgpu-a');
    assert.deepStrictEqual(seen.inits, ['webgpu-a']);
    assert.strictEqual(readyFor(seen, 'webgpu-b').length, 0, 'never ready for the wrong model');
  });

  test('a failed load of B is reported failed for B; asking for A again restores A', async () => {
    const { request, seen } = await mountLoading({
      mountState: gpu({ modelId: 'webgpu-a' }),
      replies: (id) => (id === 'webgpu-b' ? { type: 'error', message: 'out of memory', phase: 'session-create' } : { type: 'ready' }),
    });
    await request('webgpu-b');
    const failed = seen.failed.filter((f) => f.modelId === 'webgpu-b');
    assert.strictEqual(failed.length, 1);
    assert.match(failed[0].message, /out of memory/);
    assert.strictEqual(app.orchestrator.getModelId(), null);
    await request('webgpu-a', 2);
    assert.strictEqual(app.orchestrator.getModelId(), 'webgpu-a');
    assert.strictEqual(readyFor(seen, 'webgpu-a').length >= 1, true);
  });

  test('a failed request is one attempt: no backoff retry answers for it later', async () => {
    const { request, seen } = await mountLoading({
      replies: (id) => ({ type: 'error', message: 'nope', phase: 'session-create' }),
    });
    await request('webgpu-b');
    const initsAfter = seen.inits.length;
    await new Promise((r) => setTimeout(r, 30));
    await settle();
    assert.strictEqual(seen.inits.length, initsAfter);
    assert.strictEqual(seen.inits.filter((i) => i === 'webgpu-b').length, 1);
  });

  test('a failed unproven model (capability, twice) does not condemn fp16 for the default model', async () => {
    stubGpu();
    const { request, seen } = await mountLoading({
      replies: (id) => (id === 'webgpu-exp'
        ? { type: 'error', message: 'cannot run it', phase: 'warmup', bytesVerified: true }
        : { type: 'ready' }),
    });
    await request('webgpu-exp', 1);
    await request('webgpu-exp', 2);
    assert.deepStrictEqual(seen.ensure.map((e) => e.join(':')), ['fp16:webgpu-exp', 'fp16:webgpu-exp']);
    await request('webgpu-default', 3);
    assert.deepStrictEqual(seen.ensure.at(-1), ['fp16', 'webgpu-default'], 'the default still asks for fp16');
    assert.strictEqual(app.orchestrator.getModelId(), 'webgpu-default');
  });

  test('a later request supersedes one in flight: no ready is ever reported for the first', async () => {
    const answers = {};
    const { request, seen } = await mountLoading({
      replies: (id) => { if (id === 'webgpu-c') return { type: 'ready' }; return null; }, // B never answers
    });
    await request('webgpu-b', 1);
    assert.strictEqual(app.orchestrator.isLoading(), true);
    await request('webgpu-c', 2);
    for (let i = 0; i < 100 && app.orchestrator.getModelId() !== 'webgpu-c'; i++) await new Promise((r) => setTimeout(r, 5));
    assert.strictEqual(app.orchestrator.getModelId(), 'webgpu-c');
    assert.strictEqual(readyFor(seen, 'webgpu-b').length, 0);
    assert.strictEqual(readyFor(seen, 'webgpu-c').length, 1);
    assert.strictEqual(seen.failed.filter((f) => f.modelId === 'webgpu-b').length, 0, 'a superseded load is not a failure');
  });
});

describe('Retry of a kept recording goes to the model now in use (R4)', () => {
  test('a CPU recording kept for a model that is no longer selected is processed by the selected one, and the reroute is logged with both ids', async () => {
    const calls = [];
    app = await mountCaptureApp({
      api: { processAudio: async (_a, o) => { calls.push(o.model); return { success: true, text: 'words' }; } },
    });
    await app.engineState(CPU);
    app.kept.keep({ ...webmJob(), plan: { modelId: 'local-broken' } });
    await app.retry();
    assert.deepStrictEqual(calls, ['local-fast']);
    assert.ok(app.logged.some((l) => /retry rerouted/.test(l) && l.includes('local-broken') && l.includes('local-fast')), app.logged.join('\n'));
    assert.strictEqual(app.kept.get(), null, 'delivered, so no longer held');
  });

  test('a failed rerouted retry keeps the audio, planned for the model now in use', async () => {
    app = await mountCaptureApp({ api: { processAudio: async () => ({ success: false, error: 'boom' }) } });
    await app.engineState(CPU);
    app.kept.keep({ ...webmJob(), plan: { modelId: 'local-broken' } });
    await app.retry();
    assert.strictEqual(app.kept.get()?.plan.modelId, 'local-fast');
  });

  test('a Recorded job whose decode settings cannot be read is kept and reported; no other decode path is tried', async () => {
    const chunks = [];
    app = await mountCaptureApp({
      api: {
        recordedCapabilities: async () => { throw new Error('ipc closed'); },
        liveTranscribeChunk: async (...a) => { chunks.push(a); return { success: true, text: 'quietly decoded' }; },
      },
    });
    await app.engineState(CPU);
    app.kept.keep(pcmJob());
    await app.retry();
    assert.deepStrictEqual(chunks, [], 'no silent switch to windows');
    assert.ok(app.kept.get(), 'the audio is kept');
    assert.ok(app.tray.some((t) => /Transcription failed/.test(t.detail)), JSON.stringify(app.tray));
  });

  test('the model still in use: no reroute line', async () => {
    const calls = [];
    app = await mountCaptureApp({ api: { processAudio: async (_a, o) => { calls.push(o.model); return { success: true, text: 'w' }; } } });
    await app.engineState(CPU);
    app.kept.keep(webmJob());
    await app.retry();
    assert.deepStrictEqual(calls, ['local-fast']);
    assert.ok(!app.logged.some((l) => /retry rerouted/.test(l)));
  });
});
