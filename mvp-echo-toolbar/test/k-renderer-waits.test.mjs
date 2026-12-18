/** P1 — the renderer's IPC waits end, and an expiry means "unknown", nothing more. */
import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert';
import { mountCaptureApp } from '../testkit/capture-app-harness.mjs';

let app;
afterEach(() => { app?.unmount(); app = undefined; });

const never = () => new Promise(() => {});
const flush = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)); };
const after = async (t, ms) => { await flush(); t.mock.timers.tick(ms); await flush(); };
const clock = (t) => t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
const webmJob = () => ({ plan: { modelId: 'local-fast' }, language: 'en', durationSec: 5, mutedMs: 0, webm: new Uint8Array([1, 2, 3]) });
const rawStop = async () => ({ pcm: new Float32Array(32000).fill(0.2), sampleRate: 16000, peak: 0.2, rms: 0.2, diag: {} });
const GPU_READY = { rev: 2, engine: 'webgpu', modelId: 'webgpu-parakeet-0.6b', status: 'ready', gpu: 'ok' };
const details = () => app.tray.map((x) => x.detail ?? x.state);

describe('CaptureApp', () => {
  test('a startup state request that never answers does not block the rest of startup', async (t) => {
    clock(t);
    const asked = [];
    app = await mountCaptureApp({
      ipc: {
        'engine:get-state': never,
        'cloud:get-config': never,
        'app-config:get': async () => { asked.push('app-config'); return {}; },
      },
    });
    await after(t, 120_000);
    await after(t, 120_000);
    assert.deepStrictEqual(asked, ['app-config']);
  });

  test('a config read that never answers at stop does not hold up the stop or lose the audio', async (t) => {
    clock(t);
    let hang = false;
    app = await mountCaptureApp({ ipc: { 'app-config:get': () => (hang ? never() : Promise.resolve({})) } });
    const heard = [];
    app.audio.startRawRecording = async () => {};
    app.audio.stopRawRecording = rawStop;
    app.orchestrator.isReady = () => true;
    app.orchestrator.transcribe = async (pcm) => { heard.push(pcm.length); return { text: 'words', processingTime: 1 }; };
    await app.engineState(GPU_READY);
    await app.toggle();
    hang = true;
    await app.toggle();
    await after(t, 5_000);
    assert.strictEqual(heard.length, 1, 'the recording was transcribed');
    assert.ok(details().includes('done'), details().join('|'));
  });

  test('a clipboard write that never answers is "not copied": audio kept, nothing aborted', async (t) => {
    clock(t);
    app = await mountCaptureApp({
      api: { copyToClipboard: never, processAudio: async () => ({ success: true, text: 'words', processingTime: 1 }) },
    });
    let aborted = 0;
    app.orchestrator.abort = () => { aborted++; };
    app.kept.keep(webmJob());
    app.tray.length = 0;
    await app.retry();
    await after(t, 30_000);
    assert.ok(app.logged.some((l) => /clipboard write NOT verified/.test(l)), 'reported as not copied');
    assert.ok(app.kept.get(), 'the audio is still held');
    assert.ok(!app.logged.some((l) => /SAFETY TIMEOUT/.test(l)));
    assert.strictEqual(aborted, 0);
  });

  test('a start abandoned by the watchdog cannot undo the recording that followed it', async (t) => {
    clock(t);
    app = await mountCaptureApp();
    const starts = [];
    let cleanups = 0;
    app.audio.startRecording = () => new Promise((resolve, reject) => starts.push({ resolve, reject }));
    const cleanup = app.audio.cleanup.bind(app.audio);
    app.audio.cleanup = () => { cleanups++; cleanup(); };
    await app.engineState({ rev: 1, engine: 'remote', modelId: 'server-model', status: 'ready', gpu: 'ok' });
    await app.toggle();
    await after(t, 25_000); // the start watchdog
    await app.toggle();
    assert.strictEqual(starts.length, 2);
    cleanups = 0;
    app.tray.length = 0;
    starts[0].reject(new Error('late failure'));
    await flush();
    assert.strictEqual(cleanups, 0, 'the new recording was not torn down');
    assert.deepStrictEqual(app.tray, [], 'and not painted over');
    await app.toggle();
    assert.ok(app.logged.some((l) => /busy/.test(l)), 'still starting: its own guard is intact');
    starts[1].resolve();
    await flush();
  });

  test('a start that timed out says the microphone did not start', async () => {
    app = await mountCaptureApp();
    app.audio.startRecording = async () => { const e = new Error('getUserMedia timed out'); e.name = 'DeadlineError'; throw e; };
    await app.engineState({ rev: 1, engine: 'remote', modelId: 'server-model', status: 'ready', gpu: 'ok' });
    app.tray.length = 0;
    await app.toggle();
    assert.ok(details().includes('Microphone did not start: press the hotkey again'), details().join('|'));
  });
});

describe('the popup and welcome windows', () => {
  const load = () => import('../app/renderer/app/ipc-deadlines.ts');

  test('every invoke through the bounded bridge settles', async (t) => {
    const { boundedIpc, ipcDeadlineMs } = await load();
    clock(t);
    const ipc = boundedIpc({ invoke: never });
    for (const channel of ['engine:list-models', 'engine:switch-model', 'cloud:get-config', 'webgpu:check-availability']) {
      let error;
      ipc.invoke(channel).catch((e) => { error = e; });
      await after(t, ipcDeadlineMs(channel));
      assert.strictEqual(error?.name, 'DeadlineError', channel);
    }
  });

  test('an answer is passed through untouched, arguments included', async () => {
    const { boundedIpc } = await load();
    const ipc = boundedIpc({ invoke: async (...a) => a });
    assert.deepStrictEqual(await ipc.invoke('engine:switch-model', 'local-fast'), ['engine:switch-model', 'local-fast']);
  });

  test('an answer that arrives after the deadline can still be applied', async (t) => {
    const { settleOrLate } = await load();
    clock(t);
    let arrive;
    const seen = [];
    let done = false;
    settleOrLate(new Promise((r) => { arrive = r; }), 1_000, 'x', (v) => seen.push(v)).then(() => { done = true; });
    await after(t, 1_000);
    assert.strictEqual(done, true, 'the caller is released');
    assert.deepStrictEqual(seen, []);
    arrive('config');
    await flush();
    assert.deepStrictEqual(seen, ['config']);
  });

  test('a connection test that never answers says so', async (t) => {
    const { boundedIpc } = await load();
    const { saveAndTestEndpoint } = await import('../app/renderer/app/endpoint-save.ts');
    clock(t);
    const ipc = boundedIpc({ invoke: (c) => (c === 'cloud:configure' ? Promise.resolve({ success: true }) : never()) });
    let probe;
    saveAndTestEndpoint((c, ...a) => ipc.invoke(c, ...a), { endpointUrl: 'u', apiKey: '' }).then((p) => { probe = p; });
    await after(t, 60_000);
    assert.strictEqual(probe?.ok, false);
    assert.strictEqual(probe.error, 'No reply from the app: try again');
  });

  test('an unanswered GPU check is unknown, not "no GPU"', async () => {
    const { gpuInfoAfterCheckError } = await load();
    const { DeadlineError } = await import('../app/renderer/app/deadlines.ts');
    assert.strictEqual(gpuInfoAfterCheckError(new DeadlineError('x', 1)), null);
    assert.deepStrictEqual(gpuInfoAfterCheckError(new Error('boom')), { available: false, error: 'Detection failed' });
  });

  test('the welcome window is not held open by an unanswered version request', async (t) => {
    const { loadWelcomeVersion } = await import('../app/renderer/app/components/WelcomeScreen.tsx');
    clock(t);
    let version;
    loadWelcomeVersion({ getAppVersion: never }).then((v) => { version = v; });
    await after(t, 30_000);
    assert.strictEqual(version, '');
  });
});
