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
    const OTHER = 'webgpu-fluid-speech-pro';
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
    await invoke('webgpu:model-ready', { ready: false, modelId: 'webgpu-fluid-speech-pro' });
    assert.strictEqual(m.state.status, 'ready');
    assert.strictEqual(m.webgpuAdapter.modelManager._readyId, GPU);
  });
});
