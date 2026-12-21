/**
 * ONE selected model serves Recorded and Live. There is no per-mode choice, no GPU swap for a
 * press, no model change when the Recorded|Live switch is flipped, and no exception per model.
 */
const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'one-sel-'));
const electronId = require.resolve('electron');
require.cache[electronId] = {
  id: electronId, filename: electronId, loaded: true,
  exports: {
    app: { getPath: () => userData, getVersion: () => '9.9.9', isPackaged: false },
    ipcMain: { handle: () => {} },
    net: {},
  },
};
const { loggerStub } = require('../testkit/electron-stub');
/** Every line the app logs while these tests run. */
const lines = [];
const loggerPath = require.resolve('../app/main/logger.js');
require.cache[loggerPath] = { id: loggerPath, filename: loggerPath, loaded: true, exports: loggerStub((...a) => lines.push(a.join(' '))) };

const S = require('../app/stt/engine-state');
const { EngineManager } = require('../app/stt/engine-manager');
const { createModelSelection } = require('../app/main/model-selection');
const registry = require('../app/stt/model-registry');

const GPU_A = 'webgpu-parakeet-0.6b';
const GPU_B = 'webgpu-fluid-speech-mini';
const CPU_A = 'local-fast';
const CPU_B = 'local-parakeet-v2';
const NEMO = 'webgpu-nemotron-streaming';
const PER_MODE_KEY = /^(recorded|live)ModelId$|^choices$/;
const ALL_IDS = [...registry.list().map((r) => r.id), 'srv-model'];
const SELECTABLE = registry.list().filter((r) => !['unavailable', 'retired'].includes(r.status)).map((r) => r.id);

/** Every key of a record that names a model. There must be exactly one: `modelId`. */
const modelKeys = (rec) => Object.keys(rec).filter((k) => /model/i.test(k) && !/^userSelectSeq$/.test(k));

/** A small seeded generator, so a failing sequence can be replayed. */
function prng(seed) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const pick = (rand, list) => list[Math.floor(rand() * list.length)];

describe('engine-state: one selection', () => {
  test('the record names one model; the per-mode machinery is gone', () => {
    assert.deepStrictEqual(modelKeys(S.createState()), ['modelId']);
    for (const name of ['choose', 'reside', 'choicesOf', 'MODES', 'CHOICE_KEY']) assert.strictEqual(S[name], undefined, name);
  });

  test('select sets engine and model together, for every registry row (Nemotron is an ordinary model)', () => {
    for (const id of ALL_IDS) {
      const s = S.select(S.createState({ modelId: CPU_A }), id);
      assert.deepStrictEqual([s.modelId, s.engine], [id, S.engineForModel(id)], id);
      assert.deepStrictEqual(modelKeys(s), ['modelId'], id);
    }
  });
});

describe('migration of a saved record, once, at startup', () => {
  const CASES = [
    ['an old record with one model', { modelId: CPU_B }, CPU_B, null],
    ['both choices equal', { modelId: CPU_B, recordedModelId: CPU_B, liveModelId: CPU_B }, CPU_B, null],
    ['they differ and Live is the resident one: Recorded still wins', { modelId: GPU_A, recordedModelId: CPU_A, liveModelId: GPU_A }, CPU_A, 'recorded'],
    ['they differ and Recorded is the resident one', { modelId: CPU_A, recordedModelId: CPU_A, liveModelId: GPU_A }, CPU_A, 'recorded'],
    ['they differ and neither is the resident one', { modelId: GPU_B, recordedModelId: CPU_A, liveModelId: GPU_A }, CPU_A, 'recorded'],
    ['a damaged choice means the resident model', { modelId: CPU_A, recordedModelId: 7, liveModelId: '' }, CPU_A, null],
    ['Nemotron (formerly live-only) as the Live choice: Recorded wins, Live follows it', { modelId: NEMO, recordedModelId: CPU_A, liveModelId: NEMO }, CPU_A, 'recorded'],
    ['Nemotron as the Recorded choice is an ordinary Recorded choice', { modelId: CPU_A, recordedModelId: NEMO, liveModelId: CPU_A }, NEMO, 'recorded'],
  ];
  for (const [name, saved, want, why] of CASES) {
    test(name, () => {
      const m = S.migrateChoices(saved);
      assert.strictEqual(m.modelId, want);
      assert.strictEqual(m.from !== null, why !== null);
      const s = S.restore(saved, { gpu: 'usable' });
      assert.deepStrictEqual([s.modelId, s.engine], [want, S.engineForModel(want)]);
      assert.deepStrictEqual(modelKeys(s), ['modelId']);
      assert.ok(!('recordedModelId' in S.toPersisted(s)) && !('liveModelId' in S.toPersisted(s)));
      assert.strictEqual(s.status === 'unknown' || s.status === 'unusable', true, 'nothing observed carries over');
    });
  }

  test('manager: a record that differs is folded into one, saved, and logged as ONE line; the second boot says nothing', async () => {
    const m = new EngineManager();
    m.webgpuAdapter.probeGpuCapability = async () => 'available';
    const saved = [];
    let onDisk = { modelId: GPU_A, recordedModelId: CPU_A, liveModelId: GPU_A, status: 'ready' }; // GPU resident, Recorded is CPU
    m._loadEngineState = () => onDisk;
    m._saveEngineState = (s) => { onDisk = JSON.parse(JSON.stringify(S.toPersisted(s))); saved.push(onDisk); };
    lines.length = 0;
    await m._restoreModelSelection();
    assert.deepStrictEqual([m.state.modelId, m.state.engine], [CPU_A, 'local'], 'the Recorded choice wins, not the loaded model');
    assert.deepStrictEqual(modelKeys(m.state), ['modelId']);
    assert.strictEqual(saved.length, 1);
    assert.deepStrictEqual(modelKeys(saved[0]), ['modelId']);
    const said = lines.filter((l) => /saved Recorded .* and Live .* differed/.test(l));
    assert.strictEqual(said.length, 1, said.join('\n'));
    assert.match(said[0], new RegExp(`kept the Recorded one, ${CPU_A}, for both`));
    lines.length = 0;
    await m._restoreModelSelection();
    assert.deepStrictEqual(lines.filter((l) => /differed/.test(l)), [], 'migrated once');
    assert.strictEqual(m.state.modelId, CPU_A);
  });
});

function manager(state) {
  const m = new EngineManager();
  const seen = [];
  const saves = [];
  m.webgpuAdapter.switchModel = async () => {};
  m.localSidecarAdapter.switchModel = async () => {};
  m.remoteAdapter.configure = () => {};
  m.setStateBroadcaster((s) => seen.push(s));
  m._saveEngineState = (s) => saves.push(JSON.parse(JSON.stringify(S.toPersisted(s))));
  m._applyState(state);
  seen.length = 0;
  return { m, seen, saves };
}

describe('EngineManager: one selection', () => {
  test('every selectable model commits, with no mode to refuse it (Nemotron included)', async () => {
    for (const id of SELECTABLE) {
      const { m, saves } = manager(S.createState({ modelId: CPU_A }));
      const r = await m.commitModel(id);
      assert.strictEqual(r.success, true, `${id}: ${JSON.stringify(r)}`);
      assert.deepStrictEqual([m.state.modelId, m.state.engine], [id, S.engineForModel(id)]);
      assert.deepStrictEqual(saves.map(modelKeys), [['modelId']], id);
    }
  });

  test('a CPU pick while a GPU model is loaded releases the GPU (one model, no second resident one)', async () => {
    const { m } = manager({ ...S.createState({ engine: 'webgpu', modelId: GPU_A, gpu: 'usable' }), status: 'ready' });
    const sent = [];
    m._getHiddenWindow = () => ({ isDestroyed: () => false, webContents: { send: (c) => sent.push(c) } });
    await m.commitModel(CPU_B);
    assert.strictEqual(m.state.modelId, CPU_B);
    assert.deepStrictEqual(sent, ['webgpu:dispose-orchestrator']);
  });

  test('a retry is rerouted when its model is not THE selected one', () => {
    const { m } = manager(S.createState({ modelId: CPU_A }));
    assert.strictEqual(m._rerouteRetry({ retry: true, model: CPU_A }).model, CPU_A);
    assert.strictEqual(m._rerouteRetry({ retry: true, model: CPU_B }).model, CPU_A);
  });
});

describe('property: no sequence of picks yields two selections', () => {
  const NOISE = [
    (s, r) => S.applyGpu(s, pick(r, ['usable', 'unusable', 'indeterminate'])),
    (s) => S.applyModelReady(s, true),
    (s) => S.applyModelReady(s, false),
    (s) => S.applyProof(s, { modelId: s.modelId, ok: true }),
    (s) => S.applyProof(s, { modelId: s.modelId, ok: false, message: 'x' }),
    (s) => S.applyDownloadProgress(s, { modelId: s.modelId, loaded: 1, total: 2, pct: 50 }),
    (s) => S.applyModelFailed(s, { modelId: s.modelId, kind: 'transport', phase: 'fetch', message: 'm' }),
    (s, r) => S.restore(S.toPersisted(s), { gpu: pick(r, ['usable', 'unusable', 'indeterminate']) }),
    // a record from an older version arrives with per-mode keys: it is folded, never kept
    (s, r) => S.restore({ ...S.toPersisted(s), recordedModelId: pick(r, ALL_IDS), liveModelId: pick(r, ALL_IDS) }, { gpu: s.gpu }),
  ];

  test('the pure record: 400 random sequences of picks, probes, loads and restarts', () => {
    for (let seed = 1; seed <= 400; seed++) {
      const rand = prng(seed);
      let s = S.createState();
      let last = s.modelId;
      for (let step = 0; step < 30; step++) {
        const before = s.modelId;
        if (rand() < 0.5) { last = pick(rand, ALL_IDS); s = S.select(s, last); assert.strictEqual(s.modelId, last, `seed ${seed}`); } else {
          const op = pick(rand, NOISE);
          s = op(s, rand);
          if (op !== NOISE[8]) assert.strictEqual(s.modelId, before, `seed ${seed}: only a pick or a restore changes the model`);
          else last = s.modelId;
        }
        assert.deepStrictEqual(modelKeys(s), ['modelId'], `seed ${seed} step ${step}`);
        assert.strictEqual(s.engine, S.engineForModel(s.modelId), `seed ${seed}`);
        for (const k of Object.keys(S.toPersisted(s))) assert.ok(!PER_MODE_KEY.test(k), `seed ${seed}: persisted ${k}`);
      }
      assert.strictEqual(s.modelId, last, `seed ${seed}: the last pick is the one selection`);
    }
  });

  test('the manager: random picks (Nemotron and every other row), the saved record always names one model', async () => {
    for (let seed = 1; seed <= 12; seed++) {
      const rand = prng(1000 + seed);
      const { m, saves } = manager(S.createState({ modelId: CPU_A }));
      let last = CPU_A;
      for (let step = 0; step < 15; step++) {
        const id = pick(rand, SELECTABLE);
        const r = await m.commitModel(id);
        assert.strictEqual(r.success, true, `${id} ${JSON.stringify(r)}`);
        last = id;
        assert.strictEqual(m.state.modelId, last);
        assert.deepStrictEqual(modelKeys(m.state), ['modelId']);
      }
      assert.ok(saves.length >= 15);
      for (const rec of saves) assert.deepStrictEqual(modelKeys(rec), ['modelId']);
      assert.strictEqual(saves.at(-1).modelId, last);
    }
  });
});

function controller(state) {
  const listeners = new Set();
  const pushes = [];
  const engine = {
    state,
    commits: [],
    onGpuReport(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    setSelectionController() {},
    async commitModel(id, opts = {}) {
      engine.commits.push([id, opts]);
      engine.state = { ...S.select(engine.state, id), ...(opts.ready === false ? {} : { status: 'ready' }) };
      return { success: true, modelId: id };
    },
    releaseGpu() {},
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
  const window = { isDestroyed: () => false, webContents: { send: () => {} } };
  const sel = createModelSelection({
    engine, modelIpc, registry,
    broadcast: (c, p) => pushes.push(JSON.parse(JSON.stringify(p))),
    getHiddenWindow: () => window,
    gpuLoadDeadlineMs: 200, busyRetryMs: 10,
  });
  return { sel, engine, pushes, report: (r) => { for (const fn of [...listeners]) fn(r); } };
}
const flush = async (n = 10) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };

describe('model:select controller: one selection, no swap', () => {
  test('there is no activate: only select and get-selection are registered', () => {
    const h = controller(S.createState({ modelId: CPU_A }));
    const handlers = new Map();
    h.sel.register({ handle: (c, fn) => handlers.set(c, fn) });
    assert.deepStrictEqual([...handlers.keys()].sort(), ['model:get-selection', 'model:select']);
    assert.strictEqual(h.sel.activate, undefined);
  });

  test('every selectable row is accepted by select, Nemotron too; a stray mode argument changes nothing', async () => {
    const h = controller(S.createState({ modelId: CPU_A }));
    for (const id of SELECTABLE.filter((x) => S.engineForModel(x) !== 'webgpu')) {
      assert.strictEqual(h.sel.select(id, { mode: 'live' }).accepted, true, id);
      await flush();
      assert.deepStrictEqual(h.engine.commits.at(-1), [id, { ready: true }]);
    }
    const nemo = h.sel.select(NEMO);
    assert.strictEqual(nemo.accepted, true);
    assert.notStrictEqual(nemo.code, 'mode-unsupported');
  });

  test('the snapshot carries the one active model and the pending job, no choices and no mode', async () => {
    const h = controller(S.createState({ modelId: CPU_A }));
    h.sel.select(CPU_B);
    assert.deepStrictEqual(Object.keys(h.sel.snapshot().pending).sort(), ['jobId', 'modelId']);
    await flush();
    const last = h.pushes.at(-1);
    assert.deepStrictEqual(Object.keys(last).sort(), ['active', 'jobs', 'pending', 'rev']);
    assert.strictEqual(last.active.modelId, CPU_B);
  });

  test('random picks: the snapshot never holds two selections', async () => {
    for (let seed = 1; seed <= 8; seed++) {
      const rand = prng(500 + seed);
      const h = controller(S.createState({ modelId: CPU_A }));
      let last = CPU_A;
      for (let step = 0; step < 10; step++) {
        const id = pick(rand, SELECTABLE.filter((x) => S.engineForModel(x) === 'local'));
        h.sel.select(id);
        last = id;
        if (rand() < 0.6) await flush();
        const snap = h.sel.snapshot();
        assert.ok(!('choices' in snap), 'no per-mode choices');
        assert.ok(!snap.pending || !('mode' in snap.pending));
      }
      await flush(30);
      assert.strictEqual(h.sel.snapshot().active.modelId, last, `seed ${seed}`);
    }
  });

  test('a first-use failure goes back to the previous model, for both modes at once', async () => {
    const h = controller(S.createState({ modelId: CPU_A }));
    h.sel.select(CPU_B);
    await flush();
    h.sel.noteDictation({ modelId: CPU_B, success: false, code: 'run-failed' });
    await h.sel.idle();
    await flush();
    assert.strictEqual(h.engine.state.modelId, CPU_A);
    assert.deepStrictEqual(h.engine.commits.at(-1), [CPU_A, { ready: true }]);
  });
});

const HIDDEN = ['local-parakeet-redux', 'local-fluid-speech-pro', 'local-cohere-nano', 'local-whistle',
  'webgpu-cohere-nano', 'webgpu-whistle-gpu', 'webgpu-phonon-2.5-en'];


describe('registry data', () => {
  test('the shipped registry is valid', () => assert.deepStrictEqual(registry.validation.errors, []));

  /** The rule the ratings were made by: Recorded speed = seconds for a 3-minute recording (3 = <=5 s, 2 = 5-15 s, 1 = >15 s). */
  const speedStars = (seconds) => (seconds <= 5 ? 3 : seconds <= 15 ? 2 : 1);

  test('every Recorded speed star is the rule applied to its own figure (read from the registry, no copied table)', () => {
    let checked = 0;
    for (const row of registry.list().filter((r) => r.ratings)) {
      const cell = row.ratings.recorded.speed;
      const seconds = /^(\d+(?:\.\d+)?) s\b/.exec(cell.text);
      if (!seconds) continue;
      assert.strictEqual(cell.stars, speedStars(Number(seconds[1])), `${row.id}: "${cell.text}"`);
      checked += 1;
    }
    assert.ok(checked >= 12, `${checked} rows checked`);
  });

  test('Nemotron\'s Recorded speed comes from its measured runs, labelled as a CPU/WASM measurement, not an estimate', () => {
    const row = registry.get(NEMO);
    const m = row.speedMeasured.recorded;
    const threeMin = m.runs.find((r) => r.audioSeconds >= 170 && r.audioSeconds <= 200);
    assert.ok(threeMin, 'a run of about 3 minutes');
    assert.ok(m.runs.some((r) => r.audioSeconds < 90) && m.runs.some((r) => r.audioSeconds > 500), 'about 1 and about 10 minutes too');
    const cell = row.ratings.recorded.speed;
    assert.strictEqual(cell.stars, speedStars(threeMin.seconds));
    assert.ok(cell.text.startsWith(`${Math.round(threeMin.seconds)} s for 3 min`), cell.text);
    assert.match(cell.text, /measured on CPU\/WASM/);
    assert.match(cell.text, /GPU not measured/);
    assert.doesNotMatch(cell.text, /estimat|n\/a/i);
    assert.ok(m.runs.every((r) => r.wer < 2.5), 'the transcripts were sane at every length');
    assert.ok(m.xRealtime <= Math.min(...m.runs.map((r) => r.audioSeconds / r.seconds)), 'the budget uses the slowest run');
    assert.strictEqual(registry.capabilitiesFor(NEMO).xRealtime, m.xRealtime);
  });

  test('every rated model has a Recorded and a Live speed star (no "n/a" left, no per-model exception)', () => {
    for (const row of registry.list().filter((r) => r.ratings)) {
      assert.ok([1, 2, 3].includes(row.ratings.recorded.speed.stars), row.id);
      assert.ok([1, 2, 3].includes(row.ratings.live.speed.stars), row.id);
    }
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

  test('bad ratings, limits or a `modes` list are refused: no row may opt out of Recorded or Live', () => {
    const data = require('../app/stt/model-registry.json');
    for (const patch of [{ modes: ['live'] }, { modes: ['recorded', 'live'] }, { modes: [] }, { recorded: { chunkS: -1 } }, { ratings: { live: {} } }, { hiddenByDefault: 'yes' }]) {
      const doc = JSON.parse(JSON.stringify(data));
      Object.assign(doc.models[0], patch);
      assert.strictEqual(registry.validate(doc).ok, false, JSON.stringify(patch));
    }
    assert.ok(registry.list().every((r) => r.modes === undefined));
  });

  test('a streaming row cannot declare Recorded windows or a batch: its recording is one sequential stream', () => {
    const data = require('../app/stt/model-registry.json');
    const doc = JSON.parse(JSON.stringify(data));
    const row = doc.models.find((m) => m.id === NEMO);
    assert.strictEqual(row.recorded, undefined);
    assert.strictEqual(registry.validate(doc).ok, true);
    row.recorded = { batch: 2 };
    assert.strictEqual(registry.validate(doc).ok, false);
    assert.ok(registry.validate(doc).errors.some((e) => /streaming row/.test(e)));
  });

  test('capabilitiesFor: streaming comes from the loader, not from a name', () => {
    assert.strictEqual(registry.capabilitiesFor(NEMO).streaming, true);
    assert.deepStrictEqual(registry.capabilitiesFor(GPU_A), { streaming: false, wordTimestamps: true, recorded: { singlePassMaxS: 90, chunkS: 30, contextS: 2 }, xRealtime: null });
    assert.deepStrictEqual(registry.capabilitiesFor('a-server-model'), { streaming: false, wordTimestamps: false, recorded: null, xRealtime: null });
    for (const row of registry.list()) {
      assert.strictEqual(registry.capabilitiesFor(row.id).streaming, registry.LOADERS[row.loader].streaming === true, row.id);
    }
  });

  test('Nemotron: streaming, pinned HF files with sizes and hashes, licence shipped, an ordinary row', () => {
    const row = registry.get(NEMO);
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
    root: fs.mkdtempSync(path.join(os.tmpdir(), 'one-sel-root-')),
    engine: { state },
    fetchImpl: () => { throw new Error('no network'); },
    startServer: async () => ({ port: 1 }),
    urlFor: (n) => n,
  });

  test('entries carry ratings and hiddenByDefault, and no `modes`', async () => {
    const { models } = await ipcFor(S.createState({ modelId: CPU_A })).catalog();
    const by = new Map(models.map((m) => [m.id, m]));
    assert.strictEqual(by.get(CPU_A).ratings.live.speed.text, '9% busy, 413 ms');
    assert.strictEqual(by.get(CPU_A).hiddenByDefault, false);
    assert.strictEqual(by.get('local-whistle').hiddenByDefault, true);
    assert.ok(models.every((m) => !('modes' in m)));
    assert.strictEqual(by.get('local-phonon-2.5-en').ratings, null);
  });

  test('the one selected model cannot be removed; another one can be asked', async () => {
    const m = ipcFor(S.createState({ engine: 'webgpu', modelId: GPU_A }));
    const r = await m.remove(GPU_A);
    assert.strictEqual(r.success, false);
    assert.strictEqual(r.code, 'SELECTED', JSON.stringify(r));
    const other = await m.remove(CPU_B);
    assert.notStrictEqual(other.code, 'SELECTED');
  });
});
