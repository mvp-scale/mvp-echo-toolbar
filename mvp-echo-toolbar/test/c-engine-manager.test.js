/** Area C — EngineManager, model store and main-process wiring. */
const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'c-mgr-'));
const electronId = require.resolve('electron');
const handlers = new Map();
require.cache[electronId] = {
  id: electronId, filename: electronId, loaded: true,
  exports: {
    app: { getPath: () => userData, getVersion: () => '9.9.9', isPackaged: false },
    ipcMain: { handle: (c, fn) => handlers.set(c, fn) },
    net: {},
  },
};

const { EngineManager } = require('../app/stt/engine-manager');
const S = require('../app/stt/engine-state');
const { ensureModel, pruneAfterLoad } = require('../app/main/model-store');

const GPU = 'webgpu-parakeet-0.6b';
const loading = () => ({ ...S.createState({ engine: 'webgpu', modelId: GPU, gpu: 'usable' }), status: 'loading' });
function manager(state = loading()) {
  const m = new EngineManager();
  const seen = [];
  m.setStateBroadcaster((s) => seen.push(s));
  m._applyState(state);
  seen.length = 0;
  m._resolveReady();
  m.setupIPC({});
  return { m, seen, invoke: (c, ...a) => handlers.get(c)({}, ...a) };
}
const failure = { modelId: GPU, kind: 'transport', phase: 'fetch', message: 'offline' };

describe('a failed load reaches the record', () => {
  test('webgpu:model-failed marks failed once, and the adapter is no longer ready', async () => {
    const { m, seen, invoke } = manager();
    m.webgpuAdapter.modelManager.setReady(true);
    await invoke('webgpu:model-failed', failure);
    await invoke('webgpu:model-failed', failure);
    assert.strictEqual(m.state.status, 'failed');
    assert.strictEqual(m.webgpuAdapter.modelManager.isModelDownloaded(), false);
    assert.strictEqual(seen.length, 1, 'an identical failure must not rebroadcast');
  });

  test('--no-failed-state: it reads as loading, as before', async () => {
    const { m, invoke } = manager({ ...loading(), status: 'ready' });
    m.failedStateEnabled = false;
    await invoke('webgpu:model-failed', failure);
    assert.strictEqual(m.state.status, 'loading');
    m.reportDownloadProgress({ modelId: GPU, loaded: 1, total: 2, pct: 50 });
    m.noteDownloadFailed({ modelId: GPU, message: 'x' });
    assert.strictEqual(m.state.status, 'downloading');
  });

  test('failed never reaches engine-state.json', async () => {
    const { m, invoke } = manager();
    await invoke('webgpu:model-failed', failure);
    m._saveEngineState(m.state);
    const saved = JSON.parse(fs.readFileSync(path.join(userData, 'engine-state.json'), 'utf8'));
    assert.strictEqual(saved.status, 'unknown');
    assert.ok(!saved.failure);
  });

  test('EN-05: a failed download leaves "downloading"', () => {
    const { m } = manager();
    m.reportDownloadProgress({ modelId: GPU, loaded: 1, total: 2, pct: 47 });
    m.noteDownloadFailed({ modelId: GPU, message: 'reset' });
    assert.strictEqual(m.state.status, 'failed');
    assert.strictEqual(m.state.failure.kind, 'transport');
  });
});

describe('prune only after the replacement has loaded', () => {
  const TINY = {
    fp16: [{ name: 'encoder-model.fp16.onnx', bytes: 10, key: 'encoderUrl' }],
    fp32: [{ name: 'encoder-model.onnx', bytes: 10, key: 'encoderUrl' }],
  };
  const dirWith = (...names) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'c-store-'));
    for (const n of names) fs.writeFileSync(path.join(dir, n), Buffer.alloc(10));
    return dir;
  };
  const opts = (dir) => ({ dir, manifest: TINY, urlFor: (n) => n, fetchImpl: () => {} });

  test('a completed download alone removes nothing', async () => {
    const dir = dirWith('encoder-model.fp16.onnx', 'encoder-model.onnx');
    await ensureModel('fp16', opts(dir));
    assert.ok(fs.existsSync(path.join(dir, 'encoder-model.onnx')));
  });

  test('after a load, the other variant goes, but never fp16', () => {
    const dir = dirWith('encoder-model.fp16.onnx', 'encoder-model.onnx');
    assert.deepStrictEqual(pruneAfterLoad('fp32', dir, TINY), []);
    assert.deepStrictEqual(pruneAfterLoad('fp16', dir, TINY), ['encoder-model.onnx']);
  });

  test('nothing goes unless the loaded variant is complete on disk and known', () => {
    const dir = dirWith('encoder-model.onnx');
    assert.deepStrictEqual(pruneAfterLoad('fp16', dir, TINY), []);
    assert.deepStrictEqual(pruneAfterLoad('bogus', dir, TINY), []);
    assert.ok(fs.existsSync(path.join(dir, 'encoder-model.onnx')));
  });

  test('nothing goes while a download is writing', async () => {
    const dir = dirWith('encoder-model.fp16.onnx');
    let release;
    const busy = ensureModel('fp32', { ...opts(dir), download: () => new Promise((r) => { release = r; }) });
    fs.writeFileSync(path.join(dir, 'encoder-model.onnx'), Buffer.alloc(10));
    assert.deepStrictEqual(pruneAfterLoad('fp16', dir, TINY), []);
    release();
    await busy;
  });
});

describe('CPU path: an empty result keeps the last transcription (UX-03)', () => {
  test('lastTranscription is not overwritten with nothing', async () => {
    const { m } = manager(S.createState());
    m.lastTranscription = 'previous words';
    m._needsWavConversion = () => false;
    m._adapterForModel = () => ({ transcribe: async () => ({ text: '', processingTime: 1 }) });
    const res = await m.processAudio(new Uint8Array([1, 2, 3]), { model: 'local-fast' });
    assert.strictEqual(res.success, true);
    assert.strictEqual(m.getLastTranscription().text, 'previous words');
  });

  test('"uh" and "um" are removed from English, in the reply and the popup; other languages are untouched', async () => {
    const { m } = manager(S.createState());
    m._needsWavConversion = () => false;
    const say = async (text, language) => {
      m._adapterForModel = () => ({ transcribe: async () => ({ text, language, processingTime: 1 }) });
      return (await m.processAudio(new Uint8Array([1]), { model: 'local-fast' })).text;
    };
    assert.strictEqual(await say('Um, send the uh invoice.', 'en'), 'Send the invoice.');
    assert.strictEqual(m.getLastTranscription().text, 'Send the invoice.');
    assert.strictEqual(await say('Um.', undefined), '');
    assert.strictEqual(m.getLastTranscription().text, 'Send the invoice.');
    assert.strictEqual(await say('Wir treffen uns um acht.', 'de'), 'Wir treffen uns um acht.');
  });
});

describe('webgpu:model-ready names the model that loaded (WP3)', () => {
  test('{ready, modelId} marks that model; a bare boolean marks the selected one', async () => {
    const { m, invoke } = manager();
    await invoke('webgpu:model-ready', { ready: true, modelId: GPU });
    assert.strictEqual(m.webgpuAdapter.modelManager.isModelDownloaded(GPU), true);
    assert.strictEqual(m.webgpuAdapter.modelManager.isModelDownloaded('webgpu-some-other'), false);
    await invoke('webgpu:model-ready', false);
    assert.strictEqual(m.webgpuAdapter.modelManager.isModelDownloaded(GPU), false);
    await invoke('webgpu:model-ready', true);
    assert.strictEqual(m.webgpuAdapter.modelManager._readyId, GPU, 'the selected GPU model is the one that loaded');
  });

  test('a stale report for another model is ignored (S3)', async () => {
    const { m, invoke } = manager(); // the selected model is GPU, status loading
    const OTHER = 'webgpu-whistle-gpu';
    const logged = [];
    const orig = console.log;
    console.log = (...a) => { logged.push(a.join(' ')); };
    try { await invoke('webgpu:model-ready', { ready: true, modelId: OTHER }); } finally { console.log = orig; }
    assert.strictEqual(m.state.status, 'loading', 'the selected model is not marked ready by another model');
    assert.strictEqual(m.webgpuAdapter.modelManager.isModelDownloaded(GPU), false);
    assert.strictEqual(m.webgpuAdapter.modelManager._readyId, null);
    await invoke('webgpu:model-ready', { ready: true, modelId: GPU });
    assert.strictEqual(m.state.status, 'ready');
    assert.strictEqual(m.webgpuAdapter.modelManager._readyId, GPU);
  });

  test('a stale ready:false for another model does not clear the selected model', async () => {
    const { m, invoke } = manager();
    await invoke('webgpu:model-ready', { ready: true, modelId: GPU });
    await invoke('webgpu:model-ready', { ready: false, modelId: 'webgpu-whistle-gpu' });
    assert.strictEqual(m.state.status, 'ready');
    assert.strictEqual(m.webgpuAdapter.modelManager._readyId, GPU);
  });
});

describe('the selection controller seams', () => {
  const CPU_A = 'local-fast';
  const CPU_B = 'local-whistle';
  function bare() {
    const { m, seen, invoke } = manager({ ...S.createState({ modelId: CPU_A }), status: 'ready' });
    m._saveEngineState = (s) => { m.saved = s; };
    m.localSidecarAdapter = { switchModel: async () => {}, getConfig: () => ({}) };
    return { m, seen, invoke };
  }

  test('engine:switch-model is no longer an IPC handler; switchModel stays as the wrapper', () => {
    const { m } = bare();
    assert.ok(!handlers.has('engine:switch-model'));
    assert.strictEqual(typeof m.switchModel, 'function');
  });

  test('with a controller attached, switchModel is the controller\'s job', async () => {
    const { m } = bare();
    const asked = [];
    m.setSelectionController({ switchAndWait: async (id) => { asked.push(id); return { success: true, modelId: id }; } });
    assert.deepStrictEqual(await m.switchModel(CPU_B), { success: true, modelId: CPU_B });
    assert.deepStrictEqual(asked, [CPU_B]);
  });

  test('without one, a failed engine-side switch is a failure (success:false), never success + warning', async () => {
    const { m } = bare();
    m.localSidecarAdapter.switchModel = async () => { throw Object.assign(new Error('not downloaded'), { code: 'not-installed' }); };
    const r = await m.switchModel(CPU_B);
    assert.strictEqual(r.success, false);
    assert.strictEqual(r.code, 'not-installed');
  });

  test('commitModel commits, persists and marks the CPU record ready; a refusal changes nothing', async () => {
    const { m } = bare();
    const r = await m.commitModel(CPU_B);
    assert.deepStrictEqual([r.success, r.previous], [true, CPU_A]);
    assert.deepStrictEqual([m.state.modelId, m.state.status], [CPU_B, 'ready']);
    assert.strictEqual(m.saved.modelId, CPU_B);
    assert.strictEqual(S.toPersisted(m.saved).status, 'unknown', 'ready is never persisted');
    const gone = await m.commitModel('local-phonon-2.5-en');
    assert.deepStrictEqual([gone.success, gone.code], [false, 'model-unavailable']);
    assert.strictEqual(m.state.modelId, CPU_B);
  });

  test('commitModel fails without touching the record when the adapter refuses', async () => {
    const { m } = bare();
    m.localSidecarAdapter.switchModel = async () => { throw Object.assign(new Error('not downloaded'), { code: 'not-installed' }); };
    const r = await m.commitModel(CPU_B);
    assert.deepStrictEqual([r.success, r.code], [false, 'not-installed']);
    assert.strictEqual(m.state.modelId, CPU_A);
    assert.strictEqual(m.saved, undefined);
  });

  test('leaving the GPU releases the window; a GPU commit marks ready and sets the model manager', async () => {
    const { m } = bare();
    const sent = [];
    m._getHiddenWindow = () => ({ isDestroyed: () => false, webContents: { send: (c) => sent.push(c) } });
    m.webgpuAdapter.switchModel = async () => {};
    await m.commitModel(GPU);
    assert.deepStrictEqual([m.state.modelId, m.state.status], [GPU, 'ready']);
    assert.strictEqual(m.webgpuAdapter.modelManager.isModelDownloaded(GPU), true);
    assert.deepStrictEqual(sent, []);
    await m.commitModel(CPU_A);
    assert.deepStrictEqual(sent, ['webgpu:dispose-orchestrator']);
  });

  test('noteProof marks a CPU record failed / ready and rebroadcasts only a visible change', () => {
    const { m, seen } = bare();
    m.noteProof({ modelId: CPU_A, ok: false, message: 'boom' });
    assert.strictEqual(m.state.status, 'failed');
    m.noteProof({ modelId: CPU_A, ok: false, message: 'boom' });
    assert.strictEqual(seen.length, 1);
    m.noteProof({ modelId: CPU_A, ok: true });
    assert.strictEqual(m.state.status, 'ready');
  });

  test('the window\'s load reports reach listeners, whichever model they name, before the record sees them', async () => {
    const { m, invoke } = bare();
    const got = [];
    const off = m.onGpuReport((r) => got.push([r.kind, r.modelId, r.ready ?? null]));
    await invoke('webgpu:model-ready', { ready: true, modelId: 'webgpu-whistle-gpu' });
    await invoke('webgpu:model-failed', { modelId: 'webgpu-whistle-gpu', kind: 'capability' });
    off();
    await invoke('webgpu:model-ready', { ready: true, modelId: GPU });
    assert.deepStrictEqual(got, [['ready', 'webgpu-whistle-gpu', true], ['failed', 'webgpu-whistle-gpu', null]]);
  });

  test('a GPU result stored by the window and every CPU dictation tell the controller (probation)', async () => {
    const { m, invoke } = bare();
    const notes = [];
    m.setSelectionController({ noteDictation: (n) => notes.push(n) });
    await invoke('webgpu:store-transcription', { text: 'x', model: GPU });
    m.localSidecarAdapter.transcribe = async () => { throw Object.assign(new Error('crash'), { code: 'run-failed' }); };
    m._needsWavConversion = () => false;
    const r = await m.processAudio(new Uint8Array([1, 2, 3]), { model: CPU_B });
    assert.strictEqual(r.success, false);
    const pcm = await m.processPcm(new Float32Array(160), { model: CPU_B });
    assert.strictEqual(pcm.code, 'run-failed');
    assert.deepStrictEqual(notes, [
      { modelId: GPU, success: true, code: undefined },
      { modelId: CPU_B, success: false, code: 'run-failed' },
      { modelId: CPU_B, success: false, code: 'run-failed' },
    ]);
  });

  test('retry of a kept recording goes to the model now in use (CPU or server), is logged, and a GPU target is left to the window', async () => {
    const { m } = bare();
    assert.deepStrictEqual(m._rerouteRetry({ retry: true, model: CPU_B }), { retry: true, model: CPU_A, rerouted: true });
    assert.deepStrictEqual(m._rerouteRetry({ model: CPU_B }), { model: CPU_B }, 'only a retry is rerouted');
    assert.deepStrictEqual(m._rerouteRetry({ retry: true, model: CPU_A }), { retry: true, model: CPU_A }, 'the active model stays');
    m._applyState({ ...S.createState({ engine: 'webgpu', modelId: GPU, gpu: 'usable' }), status: 'ready' });
    assert.deepStrictEqual(m._rerouteRetry({ retry: true, model: CPU_B }), { retry: true, model: CPU_B });
  });

  test('a model:ready report for a model that is not selected is informational for the record', async () => {
    const { m, seen, invoke } = bare();
    m._applyState({ ...S.createState({ engine: 'webgpu', modelId: GPU, gpu: 'usable' }), status: 'ready' });
    seen.length = 0;
    await invoke('webgpu:model-ready', { ready: false, modelId: 'webgpu-whistle-gpu' });
    assert.strictEqual(m.state.status, 'ready');
    assert.strictEqual(seen.length, 0);
  });
});
