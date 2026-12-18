/**
 * Recorded and Live are two independent model choices. `modelId/engine/status`
 * stay the RESIDENT model (the one GPU slot).
 */
const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'modes-'));
const electronId = require.resolve('electron');
require.cache[electronId] = {
  id: electronId, filename: electronId, loaded: true,
  exports: {
    app: { getPath: () => userData, getVersion: () => '9.9.9', isPackaged: false },
    ipcMain: { handle: () => {} },
    net: {},
  },
};
require('../testkit/electron-stub').silenceLogger();

const S = require('../app/stt/engine-state');
const { EngineManager } = require('../app/stt/engine-manager');
const { createModelSelection } = require('../app/main/model-selection');
const registry = require('../app/stt/model-registry');

const GPU_A = 'webgpu-parakeet-0.6b';
const GPU_B = 'webgpu-fluid-speech-mini';
const CPU_A = 'local-fast';
const CPU_B = 'local-parakeet-v2';
const NEMO = 'webgpu-nemotron-streaming';

const choices = (s) => [s.recordedModelId, s.liveModelId, s.modelId];

describe('engine-state: choices and the resident model', () => {
  test('an old record migrates its one selection to both', () => {
    const s = S.restore({ modelId: CPU_B, engine: 'local' });
    assert.deepStrictEqual(choices(s), [CPU_B, CPU_B, CPU_B]);
  });

  test('a new record keeps both choices and its resident', () => {
    const s = S.restore({ modelId: GPU_A, recordedModelId: CPU_A, liveModelId: GPU_A });
    assert.deepStrictEqual(choices(s), [CPU_A, GPU_A, GPU_A]);
  });

  test('a damaged choice falls back to the resident', () => {
    const s = S.restore({ modelId: CPU_A, recordedModelId: 7, liveModelId: '' });
    assert.deepStrictEqual(choices(s), [CPU_A, CPU_A, CPU_A]);
  });

  test('choosing a GPU model makes it resident', () => {
    const s = S.choose(S.createState({ modelId: CPU_A }), GPU_A, ['live']);
    assert.deepStrictEqual(choices(s), [CPU_A, GPU_A, GPU_A]);
    assert.strictEqual(s.engine, 'webgpu');
  });

  test('choosing a CPU model keeps the other mode\'s GPU model resident and ready', () => {
    const start = { ...S.createState({ engine: 'webgpu', modelId: GPU_A }), status: 'ready' };
    const s = S.choose(start, CPU_B, ['recorded']);
    assert.deepStrictEqual(choices(s), [CPU_B, GPU_A, GPU_A]);
    assert.strictEqual(s.status, 'ready');
  });

  test('with no GPU choice left the recorded choice is resident', () => {
    const s = S.choose(S.createState({ engine: 'webgpu', modelId: GPU_A, recordedModelId: CPU_A }), CPU_B, ['live']);
    assert.deepStrictEqual(choices(s), [CPU_A, CPU_B, CPU_A]);
    assert.strictEqual(s.engine, 'local');
  });

  test('select (no mode) sets both', () => {
    const s = S.select(S.createState({ engine: 'webgpu', modelId: GPU_A, recordedModelId: CPU_A }), CPU_B);
    assert.deepStrictEqual(choices(s), [CPU_B, CPU_B, CPU_B]);
  });

  test('reside moves only the resident model', () => {
    const s = S.reside(S.createState({ engine: 'webgpu', modelId: GPU_A, recordedModelId: GPU_B, liveModelId: GPU_A }), GPU_B);
    assert.deepStrictEqual(choices(s), [GPU_B, GPU_A, GPU_B]);
    assert.strictEqual(s.status, 'unknown');
  });
});

function manager(state) {
  const m = new EngineManager();
  const seen = [];
  const sent = [];
  m.webgpuAdapter.switchModel = async () => {};
  m.localSidecarAdapter.switchModel = async () => {};
  m.remoteAdapter.configure = () => {};
  m.setStateBroadcaster((s) => seen.push(s));
  m._getHiddenWindow = () => ({ isDestroyed: () => false, webContents: { send: (c) => sent.push(c) } });
  m._applyState(state);
  seen.length = 0;
  return { m, seen, sent };
}
const gpuReady = (extra) => ({ ...S.createState({ engine: 'webgpu', modelId: GPU_A, gpu: 'usable', ...extra }), status: 'ready' });

describe('EngineManager.commitModel with a mode', () => {
  test('a CPU choice for one mode does not release the GPU, and is broadcast', async () => {
    const { m, seen, sent } = manager(gpuReady());
    const r = await m.commitModel(CPU_B, { mode: 'recorded' });
    assert.strictEqual(r.success, true);
    assert.deepStrictEqual(choices(m.state), [CPU_B, GPU_A, GPU_A]);
    assert.strictEqual(m.state.status, 'ready');
    assert.deepStrictEqual(sent, []);
    assert.strictEqual(seen.length, 1);
  });

  test('the last GPU choice leaving releases the GPU', async () => {
    const { m, sent } = manager(gpuReady({ recordedModelId: CPU_A }));
    await m.commitModel(CPU_B, { mode: 'live' });
    assert.deepStrictEqual(choices(m.state), [CPU_A, CPU_B, CPU_A]);
    assert.deepStrictEqual(sent, ['webgpu:dispose-orchestrator']);
  });

  test('resident only: choices unchanged, status loading', async () => {
    const { m } = manager(gpuReady({ recordedModelId: GPU_B }));
    await m.commitModel(GPU_B, { ready: false, resident: true });
    assert.deepStrictEqual(choices(m.state), [GPU_B, GPU_A, GPU_B]);
    assert.strictEqual(m.state.status, 'loading');
  });

  test('a live-only model is refused for Recorded and, with no mode, only goes to Live', async () => {
    const { m } = manager(S.createState({ modelId: CPU_A }));
    const refused = await m.commitModel(NEMO, { mode: 'recorded' });
    assert.strictEqual(refused.success, false);
    assert.strictEqual(refused.code, 'mode-unsupported');
    await m.commitModel(NEMO, {});
    assert.deepStrictEqual(choices(m.state), [CPU_A, NEMO, NEMO]);
  });

  test('a saved live-only Recorded choice is replaced at restore', async () => {
    const { m } = manager(S.createState({ modelId: CPU_A }));
    m.webgpuAdapter.probeGpuCapability = async () => 'available';
    m._loadEngineState = () => ({ modelId: NEMO, recordedModelId: NEMO, liveModelId: NEMO });
    m._saveEngineState = () => {};
    await m._restoreModelSelection();
    assert.strictEqual(m.state.recordedModelId, CPU_A);
    assert.strictEqual(m.state.liveModelId, NEMO);
  });

  test('a retry is rerouted only when its model is neither choice', () => {
    const { m } = manager(S.createState({ modelId: CPU_A, liveModelId: CPU_B }));
    assert.strictEqual(m._rerouteRetry({ retry: true, model: CPU_B }).model, CPU_B);
    assert.strictEqual(m._rerouteRetry({ retry: true, model: 'local-whistle' }).model, CPU_A);
  });
});

function controller(state, { now } = {}) {
  const listeners = new Set();
  const sent = [];
  const pushes = [];
  const engine = {
    state,
    commits: [],
    released: 0,
    onGpuReport(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    setSelectionController() {},
    async commitModel(id, opts = {}) {
      engine.commits.push([id, opts]);
      if (opts.resident) engine.state = { ...S.reside(engine.state, id), status: 'loading' };
      else {
        engine.state = { ...S.choose(engine.state, id, opts.mode ? [opts.mode] : ['recorded', 'live']) };
        if (opts.ready !== false) engine.state = { ...engine.state, status: 'ready' };
      }
      return { success: true, modelId: id };
    },
    releaseGpu() { engine.released += 1; },
    noteProof() {},
    localSidecarAdapter: { probe: async () => ({ success: true }) },
    remoteAdapter: { isAvailable: async () => ({ available: true }), switchModel: async () => {} },
  };
  const modelIpc = {
    installPlan: () => ({ known: true, bundled: false, variant: 'v', needsInstall: false }),
    install: async () => ({ success: true }),
    verifyFiles: async () => ({ ok: true }),
    cancel: () => ({ success: true }),
    detailLine() {}, setSelection() {}, setMayInstall() {}, onInstallProgress() { return () => {}; },
  };
  const window = { isDestroyed: () => false, webContents: { send: (c, p) => sent.push([c, p]) } };
  const sel = createModelSelection({
    engine, modelIpc, registry,
    broadcast: (c, p) => pushes.push(JSON.parse(JSON.stringify(p))),
    getHiddenWindow: () => window,
    gpuLoadDeadlineMs: 200, busyRetryMs: 10, ...(now ? { now } : {}),
  });
  const report = (r) => { for (const fn of [...listeners]) fn(r); };
  return { sel, engine, sent, pushes, report };
}
const flush = async (n = 10) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };

describe('select with a mode', () => {
  test('the snapshot carries both choices and the pending job its mode', async () => {
    const h = controller(S.createState({ modelId: CPU_A }));
    assert.strictEqual(h.sel.select(CPU_B, { mode: 'live' }).accepted, true);
    assert.strictEqual(h.sel.snapshot().pending.mode, 'live');
    await flush();
    assert.deepStrictEqual(h.engine.commits, [[CPU_B, { ready: true, mode: 'live' }]]);
    assert.deepStrictEqual(h.pushes.at(-1).choices, { recorded: CPU_A, live: CPU_B });
  });

  test('a live-only model cannot be chosen for Recorded; a bad mode is refused', () => {
    const h = controller(S.createState({ modelId: CPU_A }));
    assert.strictEqual(h.sel.select(NEMO, { mode: 'recorded' }).code, 'mode-unsupported');
    assert.strictEqual(h.sel.select(CPU_B, { mode: 'both' }).code, 'BAD_INPUT');
  });

  test('model:select passes the mode through IPC', async () => {
    const h = controller(S.createState({ modelId: CPU_A }));
    const handlers = new Map();
    h.sel.register({ handle: (c, fn) => handlers.set(c, fn) });
    await handlers.get('model:select')({}, CPU_B, 'live');
    await flush();
    assert.strictEqual(h.engine.state.liveModelId, CPU_B);
    assert.strictEqual(h.engine.state.recordedModelId, CPU_A);
    assert.strictEqual((await handlers.get('model:activate')({}, CPU_B)).accepted, false);
  });

  test('a CPU choice while the other mode\'s GPU model is resident keeps the GPU', async () => {
    const h = controller(gpuReady());
    h.sel.select(CPU_B, { mode: 'recorded' });
    await flush();
    assert.strictEqual(h.engine.released, 0);
    assert.strictEqual(h.engine.state.modelId, GPU_A);
  });

  test('a first-use failure reverts that mode only', async () => {
    const h = controller(S.createState({ modelId: CPU_A, liveModelId: CPU_A }));
    h.sel.select(CPU_B, { mode: 'live' });
    await flush();
    h.sel.noteDictation({ modelId: CPU_B, success: false, code: 'run-failed' });
    await h.sel.idle();
    await flush();
    assert.deepStrictEqual(choices(h.engine.state), [CPU_A, CPU_A, CPU_A]);
    assert.deepStrictEqual(h.engine.commits.at(-1), [CPU_A, { ready: true, mode: 'live' }]);
  });
});

describe('activate: the GPU swap a press asks for', () => {
  const two = () => gpuReady({ recordedModelId: GPU_B });

  test('moves only the resident model and reports it loading', async () => {
    const h = controller(two());
    assert.deepStrictEqual(await h.sel.activate(GPU_B), { accepted: true });
    assert.deepStrictEqual(h.engine.commits, [[GPU_B, { ready: false, resident: true }]]);
    assert.strictEqual(h.sel.snapshot().jobs[GPU_B].phase, 'loading');
    h.report({ kind: 'ready', ready: true, modelId: GPU_B });
    assert.strictEqual(h.sel.snapshot().jobs[GPU_B].phase, 'ready');
  });

  test('refused busy while a GPU model is still loading, so a swap is never superseded', async () => {
    const h = controller(two());
    await h.sel.activate(GPU_B);
    const r = await h.sel.activate(GPU_A);
    assert.strictEqual(r.accepted, false);
    assert.strictEqual(r.code, 'busy');
  });

  test('a swap that never answers stops blocking after the load deadline', async () => {
    let t = 0;
    const h = controller(two(), { now: () => t });
    await h.sel.activate(GPU_B);
    t = 201;
    assert.strictEqual((await h.sel.activate(GPU_A)).accepted, true);
  });

  test('two presses at once make one swap', async () => {
    const h = controller(two());
    const [a, b] = await Promise.all([h.sel.activate(GPU_B), h.sel.activate(GPU_B)]);
    assert.ok(a.accepted);
    assert.strictEqual(h.engine.commits.length, 1);
    assert.ok(b.accepted === true || b.code === 'busy');
  });

  test('refused while a select job runs', async () => {
    const h = controller(two());
    h.sel.select(CPU_B, { mode: 'recorded' });
    assert.strictEqual((await h.sel.activate(GPU_B)).code, 'busy');
  });

  test('a failed load leaves the other mode\'s model activatable', async () => {
    const h = controller(two());
    await h.sel.activate(GPU_B);
    h.engine.state = { ...h.engine.state, status: 'failed' };
    assert.strictEqual((await h.sel.activate(GPU_A)).accepted, true);
  });

  test('only a chosen GPU model can be activated', async () => {
    const h = controller(gpuReady());
    assert.strictEqual((await h.sel.activate(CPU_A)).accepted, false);
    assert.strictEqual((await h.sel.activate(GPU_B)).code, 'not-chosen');
    assert.strictEqual((await h.sel.activate(GPU_A)).accepted, true);
    assert.strictEqual(h.engine.commits.length, 0, 'the resident model needs no commit');
  });
});

const MOCK = {
  'local-fast': [[2, '3.15%'], [3, '2.4 s'], [2, '6.4%'], [3, '9% busy, 413 ms']],
  'local-parakeet-v2': [[3, '1.71%'], [2, '7.8 s'], [3, '3.5%'], [3, '38% busy, 234 ms']],
  'local-fluid-speech-mini': [[3, '1.9%'], [2, '7.7 s'], [3, '4.2%'], [2, '72% busy, 430 ms']],
  'local-parakeet-redux': [[3, '2.03%'], [2, '9.6 s'], [3, '4.4%'], [3, '30% busy, 327 ms']],
  'local-fluid-speech-pro': [[3, '1.78%'], [2, '9.9 s'], [3, '3.3%'], [2, '78% busy, 360 ms']],
  'local-cohere-nano': [[2, '1.95%'], [2, '6.55 s'], [3, '3.1%'], [3, '28% busy, 234 ms']],
  'local-whistle': [[1, '4.35%'], [2, '5.53 s'], [1, '8.1%'], [3, '25% busy, 228 ms']],
  [GPU_A]: [[2, '3.08%'], [3, '1.4 s'], [3, '3.5%'], [3, '19% busy, 259 ms']],
  'webgpu-parakeet-redux': [[3, '2.31%'], [2, '5.2 s'], [3, '3.7%'], [3, '27% busy, 356 ms']],
  [GPU_B]: [[2, '2.89%'], [2, '8.7 s'], [3, '4.4%'], [3, '33% busy, 368 ms']],
  'webgpu-cohere-nano': [[2, '2.31%'], [1, '32.0 s'], [3, '3.1%'], [1, '91% busy, 564 ms']],
  'webgpu-whistle-gpu': [[1, '6.74%'], [2, '14 s'], [1, '8.3%'], [2, '54% busy, 335 ms']],
  'webgpu-phonon-2.5-en': [[2, '3.08%'], [2, '7.3 s'], [3, '3.7%'], [2, '79% busy, 480 ms']],
  [NEMO]: [[3, '2.3%'], [null, 'n/a -'], [3, '2.3%'], [2, '31% busy, 988 ms']],
};
const HIDDEN = ['local-parakeet-redux', 'local-fluid-speech-pro', 'local-cohere-nano', 'local-whistle',
  'webgpu-cohere-nano', 'webgpu-whistle-gpu', 'webgpu-phonon-2.5-en'];

describe('registry data', () => {
  test('the shipped registry is valid', () => assert.deepStrictEqual(registry.validation.errors, []));

  test('stars and tooltips are exactly the mock-up\'s', () => {
    for (const [id, [ra, rs, la, ls]] of Object.entries(MOCK)) {
      const r = registry.get(id).ratings;
      const flat = [r.recorded.accuracy, r.recorded.speed, r.live.accuracy, r.live.speed].map((c) => [c.stars, c.text]);
      assert.deepStrictEqual(flat, [ra, rs, la, ls], id);
    }
    assert.deepStrictEqual(registry.list().filter((r) => r.ratings).map((r) => r.id).sort(), Object.keys(MOCK).sort());
  });

  test('default hidden rows are the mock-up\'s', () => {
    assert.deepStrictEqual(registry.list().filter((r) => r.hiddenByDefault).map((r) => r.id).sort(), [...HIDDEN].sort());
  });

  test('recorded chunking limits are data: defaults plus row overrides', () => {
    assert.deepStrictEqual(registry.recordedLimitsFor(GPU_A), { singlePassMaxS: 90, chunkS: 30, contextS: 2 });
    // A row whose graph takes at most 30 s gets a window that fits it.
    assert.deepStrictEqual(registry.recordedLimitsFor(GPU_B), { singlePassMaxS: 30, chunkS: 26, contextS: 2 });
    for (const row of registry.list()) {
      const max = row.requires.maxSingleSeconds;
      if (!max) continue;
      const l = registry.recordedLimitsFor(row.id);
      assert.ok(l.singlePassMaxS <= max && l.chunkS + 2 * l.contextS <= max, row.id);
    }
    assert.strictEqual(registry.recordedLimitsFor('local-fluid-speech-mini').singlePassMaxS, 40);
    assert.strictEqual(registry.recordedLimitsFor('local-cohere-nano').singlePassMaxS, 34);
    assert.strictEqual(registry.recordedLimitsFor('some-server-model'), null);
  });

  test('bad ratings, modes or limits are refused', () => {
    const data = require('../app/stt/model-registry.json');
    for (const patch of [{ modes: ['both'] }, { modes: [] }, { recorded: { chunkS: -1 } }, { ratings: { live: {} } }, { hiddenByDefault: 'yes' }]) {
      const doc = JSON.parse(JSON.stringify(data));
      Object.assign(doc.models[0], patch);
      assert.strictEqual(registry.validate(doc).ok, false, JSON.stringify(patch));
    }
  });

  test('Nemotron: live only, streaming, pinned HF files with sizes and hashes, licence shipped', () => {
    const row = registry.get(NEMO);
    assert.deepStrictEqual(row.modes, ['live']);
    assert.strictEqual(row.loader, 'nemotron-stream');
    assert.strictEqual(registry.LOADERS[row.loader].streaming, true);
    assert.match(row.upstream.revision, /^[0-9a-f]{40}$/);
    const files = row.variants[row.defaultVariant].files;
    assert.deepStrictEqual(files.map((f) => [f.key, f.name, f.bytes]), [
      ['encoderUrl', 'encoder.q4.onnx', 42083096], ['encoderDataUrl', 'encoder.q4.data', 637898752],
      ['decoderUrl', 'decoder.onnx', 28883664], ['joinerUrl', 'joiner.onnx', 6894757], ['tokenizerUrl', 'tokens.txt', 8952],
    ]);
    for (const f of files) assert.match(f.sha256, /^[0-9a-f]{64}$/);
    const store = require('../app/main/model-store');
    assert.strictEqual(store.sourceFor(row).kind, 'huggingface');
    const dir = path.join(__dirname, '..', 'app', 'stt', 'licences', 'nemotron-speech-streaming');
    assert.match(fs.readFileSync(path.join(dir, 'LICENSE.md'), 'utf8'), /NVIDIA Open Model License/);
    assert.match(fs.readFileSync(path.join(dir, 'NOTICE'), 'utf8'), /Licensed by NVIDIA Corporation/);
  });
});

describe('the catalog and removal', () => {
  const { createModelIpc } = require('../app/main/model-ipc');
  const ipcFor = (state) => createModelIpc({
    root: fs.mkdtempSync(path.join(os.tmpdir(), 'modes-root-')),
    engine: { state },
    fetchImpl: () => { throw new Error('no network'); },
    startServer: async () => ({ port: 1 }),
    urlFor: (n) => n,
  });

  test('entries carry ratings, hiddenByDefault and modes', async () => {
    const { models } = await ipcFor(S.createState({ modelId: CPU_A })).catalog();
    const by = new Map(models.map((m) => [m.id, m]));
    assert.strictEqual(by.get(CPU_A).ratings.live.speed.text, '9% busy, 413 ms');
    assert.strictEqual(by.get(CPU_A).hiddenByDefault, false);
    assert.strictEqual(by.get('local-whistle').hiddenByDefault, true);
    assert.deepStrictEqual(by.get(NEMO).modes, ['live']);
    assert.deepStrictEqual(by.get(CPU_A).modes, ['recorded', 'live']);
    assert.strictEqual(by.get('local-phonon-2.5-en').ratings, null);
  });

  test('neither choice can be removed', async () => {
    const m = ipcFor(S.createState({ engine: 'webgpu', modelId: GPU_A, recordedModelId: CPU_B, liveModelId: GPU_A }));
    for (const id of [CPU_B, GPU_A]) {
      const r = await m.remove(id);
      assert.strictEqual(r.success, false);
      assert.strictEqual(r.code, 'SELECTED', `${id}: ${JSON.stringify(r)}`);
    }
  });
});
