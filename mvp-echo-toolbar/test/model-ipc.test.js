/**
 * WP4: the model picker's main-process side (app/main/model-ipc.js).
 *
 * Two kinds of test:
 *   - the catalog / install / cancel / remove channels, over fixture rows
 *     and an injected downloader (no model id or store file name from the real
 *     registry appears in these fixtures);
 *   - persistence: a relaunch with the files on disk and a saved choice makes ZERO
 *     downloads and ZERO fetches, and the saved choice survives for each engine
 *     group (local, webgpu, remote). These use the shipped registry on purpose: the
 *     promise is about the real v2 model, found through the registry, never named.
 */

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { installElectronStub, silenceLogger } = require('../testkit/electron-stub');
const { userData } = installElectronStub();
silenceLogger();

const { createModelIpc, CATALOG_CHANGED, INSTALL_PROGRESS, legacyRow } = require('../app/main/model-ipc');
const { createRegistry } = require('../app/stt/model-registry');
const shipped = require('../app/stt/model-registry');
const { manifestFromRow, storePath } = require('../app/main/model-store');
const modelInstalls = require('../app/main/model-installs');
const { EngineManager } = require('../app/stt/engine-manager');

// Planted model files are real-sized sparse files; NTFS does not keep them sparse, so a test run on
// Windows CI fills the disk (ENOSPC) unless every temp dir is removed after each test.
const __dirs = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'mvp-mipc-')); __dirs.push(d); return d; };
afterEach(() => { for (const d of __dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
const settle = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)); };

// ── Fixtures ──

const FILES = { 'enc.onnx': 30, 'dec.onnx': 20, 'vocab.txt': 10 };
const licence = { spdx: 'CC-BY-4.0', attribution: 'Fixture by Nobody', url: 'https://example.test/l', notice: 'n' };
const base = {
  publisher: 'Nobody', languages: ['en'], version: '1', requires: { backend: 'webgpu' }, licence, measured: null,
  mirror: { base: 'http://mirror.test/x' },
};
const row = (over) => ({ ...base, loader: 'fx', statusReason: null, status: 'ready', short: over.label, ...over });
const gpuFiles = () => [
  { name: 'enc.onnx', key: 'encoderUrl', bytes: FILES['enc.onnx'], sha256: null },
  { name: 'dec.onnx', key: 'decoderUrl', bytes: FILES['dec.onnx'], sha256: null },
  { name: 'vocab.txt', key: 'tokenizerUrl', bytes: FILES['vocab.txt'], sha256: null },
];
const FIXTURE = {
  models: [
    row({ id: 'local-bundled-fx', engine: 'local', label: 'Bundled', storeKey: '', bundled: true, variants: { int8: { files: [{ name: 'm.onnx', arg: '--m', bytes: 1, sha256: null }] } } }),
    row({ id: 'local-dl-fx', engine: 'local', label: 'CPU download', storeKey: 'cpufx', status: 'unproven', statusReason: 'Not tested.', variants: { int8: { files: [{ name: 'enc.onnx', arg: '--encoder', bytes: 30, sha256: null }] } } }),
    row({ id: 'webgpu-fx', engine: 'webgpu', label: 'GPU one', storeKey: 'fx', defaultVariant: 'fp16', variants: { fp16: { files: gpuFiles() }, fp32: { files: gpuFiles().map((f) => ({ ...f, name: `big-${f.name}` })) } } }),
    row({ id: 'webgpu-other-fx', engine: 'webgpu', label: 'GPU two', storeKey: 'fx2', status: 'unproven', statusReason: 'Unproven.', defaultVariant: 'fp16', variants: { fp16: { files: gpuFiles() } } }),
    row({ id: 'webgpu-legacy-fx', engine: 'webgpu', label: 'Legacy', storeKey: '', legacyNames: true, defaultVariant: 'fp16', variants: { fp16: { files: gpuFiles().map((f) => ({ ...f, name: `old-${f.name}` })) } } }),
    row({ id: 'webgpu-gone-fx', engine: 'webgpu', label: 'Gone', storeKey: 'gone', status: 'unavailable', statusReason: 'Needs a runtime we do not ship.', variants: {} }),
  ],
};

/** Injected downloader: writes the declared size, reports progress, never touches a network. */
function fakeDownload(log = []) {
  return async (url, dest, o) => {
    log.push(url);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, Buffer.alloc(o.expectedBytes, 7));
    o.onProgress?.({ loaded: o.expectedBytes, total: o.expectedBytes });
  };
}

function harness({ selected = { engine: 'local', modelId: 'local-bundled-fx' }, remote = [], registry = createRegistry(FIXTURE), download } = {}) {
  const root = tmp();
  const pushes = [];
  const downloads = [];
  const fetches = [];
  const logs = [];
  const engine = {
    state: selected,
    reported: [],
    remoteAdapter: { listModels: async () => remote },
    reportDownloadProgress(p) { this.reported.push(p); },
  };
  const m = createModelIpc({
    root, registry, engine, log: (...a) => logs.push(a.join(' ')),
    fetchImpl: () => { fetches.push(1); throw new Error('the network must not be touched'); },
    broadcast: (c, p) => pushes.push([c, p]),
    startServer: async () => ({ port: 1 }),
    urlFor: (n) => `http://127.0.0.1:1/${n}`,
    installerOverrides: { download: download || fakeDownload(downloads), downloadMulti: fakeDownload(downloads) },
  });
  const handlers = new Map();
  m.register({ handle: (c, fn) => handlers.set(c, fn) });
  return { root, pushes, downloads, fetches, logs, engine, m, call: (c, ...a) => handlers.get(c)({}, ...a), handlers };
}

const entry = (cat, id) => cat.models.find((e) => e.id === id);

// ── The channels ──

describe('model:catalog', () => {
  test('registers the four channels and answers {success, data}', async () => {
    const h = harness();
    assert.deepStrictEqual([...h.handlers.keys()].sort(), ['model:cancel', 'model:catalog', 'model:install', 'model:remove']);
    const r = await h.call('model:catalog');
    assert.strictEqual(r.success, true);
    assert.deepStrictEqual(Object.keys(r.data.groups).sort(), ['local', 'remote', 'webgpu']);
    assert.strictEqual(r.data.models.length, 6, 'one entry per row');
  });

  test('every entry carries the identity, status, sizes, licence, requires, measured and actions', async () => {
    const { data } = await harness().call('model:catalog');
    const e = entry(data, 'webgpu-fx');
    for (const k of ['id', 'label', 'publisher', 'languages', 'status', 'statusReason', 'state', 'sizes', 'licence', 'requires', 'measured', 'actions', 'group', 'variants']) {
      assert.ok(k in e, `${k} missing`);
    }
    assert.deepStrictEqual(e.sizes, { downloadBytes: 60, diskBytes: 0 });
    assert.strictEqual(e.licence.line, 'CC-BY-4.0 · Fixture by Nobody');
    assert.strictEqual(e.licence.url, 'https://example.test/l');
    assert.deepStrictEqual(e.variants.map((v) => v.variant), ['fp16', 'fp32']);
  });

  test('chips: bundled is installed, others not-installed, unproven flagged, unavailable has no action', async () => {
    const { data } = await harness({ selected: { engine: 'webgpu', modelId: 'webgpu-fx' } }).call('model:catalog');
    assert.strictEqual(entry(data, 'local-bundled-fx').state, 'installed');
    assert.deepStrictEqual(entry(data, 'local-bundled-fx').actions, ['use']);
    const sel = (await harness().call('model:catalog')).data;
    assert.deepStrictEqual(entry(sel, 'local-bundled-fx').actions, [], 'the selected bundled model has nothing to do');
    assert.strictEqual(entry(data, 'webgpu-fx').state, 'not-installed');
    assert.deepStrictEqual(entry(data, 'webgpu-fx').actions, ['install']);
    const exp = entry(data, 'webgpu-other-fx');
    assert.strictEqual(exp.unproven, true);
    assert.ok(!('confirm' in exp), 'no Unproven confirm any more');
    assert.ok(!('confirm' in entry(data, 'webgpu-fx')));
    const gone = entry(data, 'webgpu-gone-fx');
    assert.strictEqual(gone.state, 'unavailable');
    assert.deepStrictEqual(gone.actions, []);
    assert.strictEqual(gone.statusReason, 'Needs a runtime we do not ship.');
  });

  test('the selected model is marked, and its actions never include remove', async () => {
    const h = harness({ selected: { engine: 'webgpu', modelId: 'webgpu-fx' } });
    await h.call('model:install', 'webgpu-fx', 'fp16', { wait: true });
    const e = entry((await h.call('model:catalog')).data, 'webgpu-fx');
    assert.strictEqual(e.selected, true);
    assert.strictEqual(e.state, 'installed');
    assert.ok(!e.actions.includes('remove') && !e.actions.includes('use'));
  });

  test('remote: the server list is appended, a saved remote choice stays visible when the server is silent', async () => {
    const live = harness({ selected: { engine: 'remote', modelId: 'srv-a' }, remote: [{ id: 'srv-a', label: 'A' }, { id: 'srv-b' }] });
    await live.call('model:catalog');
    await live.m.refreshRemote();   // the list arrives in the background
    const { data } = await live.call('model:catalog');
    assert.deepStrictEqual(data.groups.remote.map((e) => [e.id, e.selected, e.actions]), [['srv-a', true, []], ['srv-b', false, ['use']]]);
    const silent = harness({ selected: { engine: 'remote', modelId: 'srv-a' }, remote: [] });
    await silent.call('model:catalog');
    await silent.m.refreshRemote();
    const r = (await silent.call('model:catalog')).data.groups.remote;
    assert.strictEqual(r[0].id, 'srv-a');
    assert.strictEqual(r[0].reachable, false);
    const broken = harness({ remote: [] });
    broken.engine.remoteAdapter.listModels = async () => { throw new Error('down'); };
    await broken.call('model:catalog');
    await broken.m.refreshRemote();
    assert.deepStrictEqual((await broken.call('model:catalog')).data.groups.remote, []);
  });

  test('the shipped registry builds a catalog with no throw and both controls ready', async () => {
    const h = harness({ registry: shipped });
    const { data } = await h.call('model:catalog');
    assert.ok(data.models.length >= 12);
    assert.ok(data.models.every((e) => ['local', 'webgpu', 'remote'].includes(e.group)));
    for (const e of data.models.filter((x) => x.status === 'unavailable')) assert.deepStrictEqual(e.actions, []);
  });
});

describe('input validation', () => {
  const bad = [
    ['not a string', 42], ['empty', ''], ['unknown id', 'webgpu-nope'], ['an object', { id: 'x' }], [null, null],
  ];
  for (const channel of ['model:install', 'model:cancel', 'model:remove']) {
    for (const [label, value] of bad) {
      test(`${channel} refuses ${label}`, async () => {
        const h = harness();
        const r = await h.call(channel, value, 'fp16');
        assert.strictEqual(r.success, false);
        assert.ok(r.error);
        assert.strictEqual(h.downloads.length, 0);
      });
    }
    test(`${channel} refuses an unknown variant`, async () => {
      const h = harness();
      const r = await h.call(channel, 'webgpu-fx', 'int4');
      assert.strictEqual(r.success, false);
      assert.strictEqual(r.code, 'UNKNOWN_VARIANT');
    });
  }

  test('an unavailable or bundled model cannot be installed and nothing is fetched', async () => {
    const h = harness();
    const gone = await h.call('model:install', 'webgpu-gone-fx');
    assert.strictEqual(gone.success, false);
    const bundled = await h.call('model:install', 'local-bundled-fx');
    assert.strictEqual(bundled.success, false);
    assert.strictEqual(h.downloads.length + h.fetches.length, 0);
  });

  test('the variant defaults to the row default; a prototype key is not a variant', async () => {
    const h = harness();
    const r = await h.call('model:install', 'webgpu-fx', undefined, { wait: true });
    assert.strictEqual(r.success, true);
    assert.strictEqual(r.data.variant, 'fp16');
    assert.strictEqual((await h.call('model:install', 'webgpu-fx', 'constructor')).success, false);
  });
});

describe('install, cancel, remove, verify', () => {
  test('install writes the files and a record, pushes progress and catalog-changed, and never changes the selection', async () => {
    const h = harness({ selected: { engine: 'local', modelId: 'local-bundled-fx' } });
    const r = await h.call('model:install', 'webgpu-fx', 'fp16', { wait: true });
    assert.strictEqual(r.success, true);
    const m = manifestFromRow(h.m.installer && createRegistry(FIXTURE).get('webgpu-fx'));
    for (const f of m.fp16) assert.strictEqual(fs.statSync(storePath(h.root, f.name)).size, f.bytes);
    assert.ok(modelInstalls.getRecord(h.root, 'webgpu-fx', 'fp16').record);
    assert.deepStrictEqual(h.engine.state, { engine: 'local', modelId: 'local-bundled-fx' });
    assert.ok(h.pushes.some(([c, p]) => c === INSTALL_PROGRESS && p.modelId === 'webgpu-fx' && typeof p.pct === 'number'));
    assert.ok(h.pushes.some(([c, p]) => c === CATALOG_CHANGED && p.state === 'installed'));
    assert.strictEqual(entry((await h.call('model:catalog')).data, 'webgpu-fx').state, 'installed');
  });

  test('without wait the answer is immediate and completion arrives as a push', async () => {
    const h = harness();
    const r = await h.call('model:install', 'webgpu-fx', 'fp16');
    assert.strictEqual(r.success, true);
    assert.strictEqual(r.data.state, 'installing');
    await settle();
    assert.ok(h.pushes.some(([c, p]) => c === CATALOG_CHANGED && p.state === 'installed'));
  });

  test('a second request queues, shows Queued, and can be cancelled', async () => {
    let release;
    const gate = new Promise((r) => { release = r; });
    const h = harness({ download: async (url, dest, o) => { await gate; fs.mkdirSync(path.dirname(dest), { recursive: true }); fs.writeFileSync(dest, Buffer.alloc(o.expectedBytes)); } });
    await h.call('model:install', 'webgpu-fx', 'fp16');
    const q = await h.call('model:install', 'webgpu-other-fx', 'fp16');
    assert.strictEqual(q.data.state, 'queued');
    let cat = (await h.call('model:catalog')).data;
    assert.strictEqual(entry(cat, 'webgpu-fx').state, 'downloading');
    assert.strictEqual(entry(cat, 'webgpu-other-fx').state, 'queued');
    assert.deepStrictEqual(entry(cat, 'webgpu-other-fx').actions, ['cancel']);
    assert.strictEqual((await h.call('model:cancel', 'webgpu-other-fx', 'fp16')).success, true);
    assert.strictEqual(entry((await h.call('model:catalog')).data, 'webgpu-other-fx').state, 'not-installed');
    release();
    await settle();
  });

  test('cancel of something not installing is a structured refusal', async () => {
    const r = await harness().call('model:cancel', 'webgpu-fx', 'fp16');
    assert.strictEqual(r.success, false);
    assert.strictEqual(r.code, 'NOT_INSTALLING');
  });

  test('a failed install keeps the selection, shows a retry, and deletes nothing', async () => {
    const h = harness({ download: async () => { throw Object.assign(new Error('offline'), { code: 'ECONNRESET' }); } });
    const r = await h.call('model:install', 'webgpu-fx', 'fp16', { wait: true });
    assert.strictEqual(r.success, false);
    const e = entry((await h.call('model:catalog')).data, 'webgpu-fx');
    assert.ok(['failed', 'partial'].includes(e.state), e.state);
    assert.ok(e.actions.includes('retry'));
    assert.deepStrictEqual(h.engine.state, { engine: 'local', modelId: 'local-bundled-fx' });
  });

  test('remove: refused for the selected model, works for another, frees the files', async () => {
    const h = harness({ selected: { engine: 'webgpu', modelId: 'webgpu-fx' } });
    await h.call('model:install', 'webgpu-fx', 'fp16', { wait: true });
    await h.call('model:install', 'webgpu-other-fx', 'fp16', { wait: true });
    const refused = await h.call('model:remove', 'webgpu-fx', 'fp16');
    assert.strictEqual(refused.success, false);
    assert.strictEqual(refused.code, 'SELECTED');
    assert.ok(modelInstalls.getRecord(h.root, 'webgpu-fx', 'fp16').record);
    const gone = await h.call('model:remove', 'webgpu-other-fx', 'fp16');
    assert.strictEqual(gone.success, true);
    assert.ok(gone.data.freedBytes > 0);
    assert.strictEqual(modelInstalls.getRecord(h.root, 'webgpu-other-fx', 'fp16').record, null);
    assert.ok(fs.existsSync(path.join(h.root, 'fx__enc.onnx')), 'the selected model keeps its files');
    assert.ok(h.pushes.some(([c, p]) => c === CATALOG_CHANGED && p.state === 'removed'));
  });

  test('a truncated file is marked damaged by the launch check (nothing deleted) and a repair install restores it', async () => {
    const h = harness({ selected: { engine: 'webgpu', modelId: 'webgpu-fx' } });
    await h.call('model:install', 'webgpu-fx', 'fp16', { wait: true });
    const victim = path.join(h.root, 'fx__enc.onnx');
    fs.truncateSync(victim, 3);
    assert.strictEqual(h.m.launchCheck().ok, false);
    assert.ok(fs.existsSync(victim), 'the check deletes nothing');
    const e = entry((await h.call('model:catalog')).data, 'webgpu-fx');
    assert.strictEqual(e.state, 'damaged');
    assert.ok(e.actions.includes('repair'));
    const calls = h.downloads.length;
    await h.call('model:install', 'webgpu-fx', 'fp16', { wait: true });
    assert.strictEqual(h.downloads.length, calls + 1, 'only the damaged file is fetched');
    assert.strictEqual(fs.statSync(victim).size, FILES['enc.onnx']);
    assert.strictEqual(entry((await h.call('model:catalog')).data, 'webgpu-fx').state, 'installed');
  });
});

// ── Launch ──

describe('the launch check only marks', () => {
  test('a damaged selected model is marked damaged: no download, no delete, selection unchanged', async () => {
    const h = harness({ selected: { engine: 'webgpu', modelId: 'webgpu-fx' } });
    await h.call('model:install', 'webgpu-fx', 'fp16', { wait: true });
    fs.truncateSync(path.join(h.root, 'fx__dec.onnx'), 1);
    const before = h.downloads.length;
    const r = h.m.launchCheck();
    assert.strictEqual(r.ok, false);
    assert.strictEqual(h.downloads.length, before);
    assert.strictEqual(h.fetches.length, 0);
    assert.ok(fs.existsSync(path.join(h.root, 'fx__dec.onnx')));
    assert.deepStrictEqual(h.engine.state, { engine: 'webgpu', modelId: 'webgpu-fx' });
    assert.strictEqual(entry((await h.call('model:catalog')).data, 'webgpu-fx').state, 'damaged');
  });

  test('a selected model with no record is marked missing, nothing fetched, selection kept', async () => {
    const h = harness({ selected: { engine: 'webgpu', modelId: 'webgpu-fx' } });
    const r = h.m.launchCheck();
    assert.strictEqual(r.code, 'not-installed');
    assert.strictEqual(h.fetches.length + h.downloads.length, 0);
    const e = entry((await h.call('model:catalog')).data, 'webgpu-fx');
    assert.strictEqual(e.state, 'missing');
    assert.deepStrictEqual(e.actions, ['install']);
    assert.strictEqual(h.engine.state.modelId, 'webgpu-fx');
  });

  test('a healthy selected model, a bundled one and a remote one are left alone', async () => {
    const ok = harness({ selected: { engine: 'webgpu', modelId: 'webgpu-fx' } });
    await ok.call('model:install', 'webgpu-fx', 'fp16', { wait: true });
    assert.strictEqual(ok.m.launchCheck().ok, true);
    assert.strictEqual(harness().m.launchCheck().checked, false);
    assert.strictEqual(harness({ selected: { engine: 'remote', modelId: 'srv' } }).m.launchCheck().checked, false);
  });

  test('adopt writes records for complete legacy files only, and moves nothing', () => {
    const h = harness();
    const files = createRegistry(FIXTURE).filesFor('webgpu-legacy-fx', 'fp16');
    for (const f of files) fs.writeFileSync(path.join(h.root, f.store), Buffer.alloc(f.bytes));
    const r = h.m.adopt();
    assert.deepStrictEqual(r.adopted, ['webgpu-legacy-fx/fp16']);
    assert.strictEqual(modelInstalls.getRecord(h.root, 'webgpu-legacy-fx', 'fp16').record.adopted, true);
    assert.strictEqual(h.downloads.length + h.fetches.length, 0);
  });
});

describe('lastUsedAt and prune follow a successful load', () => {
  test('a webgpu load touches that model only; a hub load prunes nothing; a disk load prunes only that model\'s other variants', async () => {
    const h = harness({ selected: { engine: 'webgpu', modelId: 'webgpu-fx' } });
    await h.call('model:install', 'webgpu-fx', 'fp16', { wait: true });
    await h.call('model:install', 'webgpu-fx', 'fp32', { wait: true });
    await h.call('model:install', 'webgpu-other-fx', 'fp16', { wait: true });
    assert.strictEqual(modelInstalls.getRecord(h.root, 'webgpu-fx', 'fp16').record.lastUsedAt, null);
    await h.m.modelLoaded({ variant: 'fp32', source: 'hub' });
    assert.ok(fs.existsSync(path.join(h.root, 'fx__big-enc.onnx')) && fs.existsSync(path.join(h.root, 'fx__enc.onnx')));
    await h.m.modelLoaded({ modelId: 'webgpu-fx', variant: 'fp16', source: 'disk' });
    assert.ok(modelInstalls.getRecord(h.root, 'webgpu-fx', 'fp16').record.lastUsedAt);
    assert.strictEqual(modelInstalls.getRecord(h.root, 'webgpu-other-fx', 'fp16').record.lastUsedAt, null);
    assert.ok(!fs.existsSync(path.join(h.root, 'fx__big-enc.onnx')), 'the other variant of the same model goes');
    assert.ok(fs.existsSync(path.join(h.root, 'fx2__enc.onnx')), 'another model is never touched');
    const cat = (await h.call('model:catalog')).data;
    assert.strictEqual(cat.lastUsed.webgpu, 'webgpu-fx');
  });

  test('--no-model-prune keeps every file but still records the use', async () => {
    const h = harness({ selected: { engine: 'webgpu', modelId: 'webgpu-fx' } });
    await h.call('model:install', 'webgpu-fx', 'fp16', { wait: true });
    await h.call('model:install', 'webgpu-fx', 'fp32', { wait: true });
    await h.m.modelLoaded({ variant: 'fp16', source: 'disk' }, { prune: false });
    assert.ok(fs.existsSync(path.join(h.root, 'fx__big-enc.onnx')));
    assert.ok(modelInstalls.getRecord(h.root, 'webgpu-fx', 'fp16').record.lastUsedAt);
  });

  test('a CPU transcription touches the CPU model once, and a failed one touches nothing', async () => {
    const h = harness({ selected: { engine: 'local', modelId: 'local-dl-fx' } });
    await h.call('model:install', 'local-dl-fx', 'int8', { wait: true });
    let result = { success: false };
    h.engine.processAudio = async () => result;
    h.m.watchLocalUse();
    await h.engine.processAudio();
    assert.strictEqual(modelInstalls.getRecord(h.root, 'local-dl-fx', 'int8').record.lastUsedAt, null);
    result = { success: true, text: 'x' };
    await h.engine.processAudio();
    assert.ok(modelInstalls.getRecord(h.root, 'local-dl-fx', 'int8').record.lastUsedAt);
  });
});

// ── model:ensure and the prefetch ──

describe('model:ensure', () => {
  test('files present: zero downloads and zero fetches, the URL map comes from the row', async () => {
    const h = harness({ selected: { engine: 'webgpu', modelId: 'webgpu-fx' } });
    await h.call('model:install', 'webgpu-fx', 'fp16', { wait: true });
    const calls = h.downloads.length;
    const r = await h.m.ensure('fp16', 'webgpu-fx');
    assert.strictEqual(r.success, true);
    assert.deepStrictEqual(Object.keys(r.urls).sort(), ['decoderUrl', 'encoderUrl', 'tokenizerUrl']);
    assert.strictEqual(r.urls.encoderUrl, 'http://127.0.0.1:1/fx__enc.onnx');
    assert.deepStrictEqual(r.filenames, { encoder: 'enc.onnx', decoder: 'dec.onnx' });
    assert.strictEqual(h.downloads.length, calls);
    assert.strictEqual(h.fetches.length, 0);
  });

  test('no model id means the legacy model, as before', async () => {
    const h = harness();
    const legacy = legacyRow(createRegistry(FIXTURE));
    for (const f of createRegistry(FIXTURE).filesFor(legacy.id, 'fp16')) fs.writeFileSync(path.join(h.root, f.store), Buffer.alloc(f.bytes));
    const r = await h.m.ensure('fp16');
    assert.strictEqual(r.success, true);
    assert.strictEqual(r.urls.encoderUrl, 'http://127.0.0.1:1/old-enc.onnx');
    assert.strictEqual(h.fetches.length, 0);
  });

  test('a model that was never installed is not fetched by ensure (S6): not-installed, no record, no request', async () => {
    const h = harness();
    const r = await h.m.ensure('fp16', 'webgpu-fx');
    assert.strictEqual(r.success, false);
    assert.strictEqual(r.code, 'not-installed');
    assert.ok(r.error);
    assert.strictEqual(modelInstalls.getRecord(h.root, 'webgpu-fx', 'fp16').record, null);
    assert.strictEqual(h.fetches.length, 0);
  });

  test('an installed model that lost a file is repaired by ensure; a failure is a result, not a throw, and leaves the record', async () => {
    const h = harness();
    await h.call('model:install', 'webgpu-fx', 'fp16', { wait: true });
    fs.rmSync(path.join(h.root, 'fx__dec.onnx'));
    // The real downloader against a fetch that fails.
    const r = await h.m.ensure('fp16', 'webgpu-fx');
    assert.strictEqual(r.success, false);
    assert.ok(r.error);
    assert.ok(modelInstalls.getRecord(h.root, 'webgpu-fx', 'fp16').record, 'a failed repair keeps the record');
    assert.ok(h.fetches.length > 0, 'the fetch stub was the only door out');
  });

  test('refuses an unknown model, a CPU model, an unknown variant, and quitting', async () => {
    const h = harness();
    assert.strictEqual((await h.m.ensure('fp16', 'webgpu-nope')).success, false);
    assert.strictEqual((await h.m.ensure('int8', 'local-dl-fx')).success, false);
    assert.strictEqual((await h.m.ensure('int4', 'webgpu-fx')).success, false);
    const q = createModelIpc({ root: h.root, registry: createRegistry(FIXTURE), engine: h.engine, fetchImpl: () => {}, isQuitting: () => true });
    assert.deepStrictEqual(await q.ensure('fp16', 'webgpu-fx'), { success: false, error: 'app is quitting', transient: true });
    assert.strictEqual(h.fetches.length, 0);
  });
});

describe('what the selection controller asks of model-ipc', () => {
  test('installPlan: bundled needs nothing, a missing model needs its default variant, an installed one nothing', async () => {
    const h = harness();
    assert.deepStrictEqual(h.m.installPlan('local-bundled-fx'), { known: true, bundled: true, variant: 'int8', needsInstall: false });
    assert.strictEqual(h.m.installPlan('nope').known, false);
    const before = h.m.installPlan('webgpu-fx');
    assert.deepStrictEqual([before.variant, before.needsInstall], ['fp16', true]);
    await h.call('model:install', 'webgpu-fx', 'fp16', { wait: true });
    assert.deepStrictEqual([h.m.installPlan('webgpu-fx').variant, h.m.installPlan('webgpu-fx').needsInstall], ['fp16', false]);
  });

  test('installPlan follows the quantisation the GPU asked ensure for', async () => {
    const h = harness();
    await h.call('model:install', 'webgpu-fx', 'fp16', { wait: true });
    await h.m.ensure('fp32', 'webgpu-fx').catch(() => {}); // not selected: falls back, but the ask is remembered
    assert.strictEqual(h.m.quantHint(), 'fp32');
    const plan = h.m.installPlan('webgpu-fx');
    assert.deepStrictEqual([plan.variant, plan.needsInstall], ['fp32', true]);
    // A CPU row never takes the GPU's hint.
    assert.strictEqual(h.m.installPlan('local-dl-fx').variant, 'int8');
  });

  test('ensure: not selected, fp32 missing but fp16 installed = the installed variant, no download; selected = fetches fp32', async () => {
    const h = harness({ selected: { engine: 'webgpu', modelId: 'webgpu-fx' } });
    await h.call('model:install', 'webgpu-fx', 'fp16', { wait: true });
    const calls = h.downloads.length;
    const r = await h.m.ensure('fp32', 'webgpu-fx');
    assert.deepStrictEqual([r.success, r.variant, r.fellBackFrom], [true, 'fp16', 'fp32']);
    assert.strictEqual(h.downloads.length, calls);

    h.m.setMayInstall((id) => id === 'webgpu-fx');
    const again = await h.m.ensure('fp32', 'webgpu-fx');
    assert.strictEqual(again.success, false, 'the stubbed network refuses');
    assert.ok(h.fetches.length > 0, 'but it tried to fetch fp32 itself');
    assert.strictEqual(again.fellBackFrom, undefined);
  });

  test('verifyFiles: ok when present, damaged when a file is the wrong size', async () => {
    const h = harness();
    await h.call('model:install', 'webgpu-fx', 'fp16', { wait: true });
    assert.deepStrictEqual(await h.m.verifyFiles('webgpu-fx', 'fp16'), { ok: true });
    assert.deepStrictEqual(await h.m.verifyFiles('local-bundled-fx', 'int8'), { ok: true });
    fs.truncateSync(path.join(h.root, 'fx__enc.onnx'), 3);
    const r = await h.m.verifyFiles('webgpu-fx', 'fp16');
    assert.deepStrictEqual([r.ok, r.code], [false, 'damaged']);
    assert.strictEqual((await h.m.verifyFiles('webgpu-other-fx', 'fp16')).code, 'not-installed');
  });

  test('install progress reaches subscribers; the catalog shows each row\'s job and the snapshot', async () => {
    const h = harness();
    const seen = [];
    const off = h.m.onInstallProgress((p) => seen.push(p.modelId));
    await h.call('model:install', 'local-dl-fx', 'int8', { wait: true });
    off();
    assert.ok(seen.includes('local-dl-fx'));
    h.m.setSelection({ jobs: () => ({ 'local-dl-fx': { phase: 'loading' } }), snapshot: () => ({ rev: 4 }) });
    const cat = (await h.call('model:catalog')).data;
    assert.deepStrictEqual(entry(cat, 'local-dl-fx').job, { phase: 'loading' });
    assert.strictEqual(entry(cat, 'webgpu-fx').job, null);
    assert.deepStrictEqual(cat.selection, { rev: 4 });
  });
});

describe('the prefetch follows the selected row', () => {
  const FP16 = { backend: 'webgpu-hybrid', encoderQuant: 'fp16' };

  test('files present: nothing is fetched and nothing is logged', async () => {
    const h = harness({ selected: { engine: 'webgpu', modelId: 'webgpu-fx' } });
    await h.call('model:install', 'webgpu-fx', 'fp16', { wait: true });
    assert.strictEqual(h.m.prefetch(FP16), undefined);
    assert.strictEqual(h.fetches.length, 0);
  });

  test('a model that was never installed through the picker is not fetched behind the user\'s back', () => {
    const h = harness({ selected: { engine: 'webgpu', modelId: 'webgpu-other-fx' } });
    assert.strictEqual(h.m.prefetch(FP16), undefined);
    assert.strictEqual(h.fetches.length + h.downloads.length, 0);
  });

  test('only for the GPU engine, only fp16 hybrid, only once', () => {
    const cpu = harness();
    assert.strictEqual(cpu.m.prefetch(FP16), undefined);
    const g = harness({ selected: { engine: 'webgpu', modelId: 'webgpu-fx' } });
    assert.strictEqual(g.m.prefetch({ backend: 'wasm', encoderQuant: 'fp32' }), undefined);
    assert.strictEqual(g.m.prefetch(null), undefined);
    assert.strictEqual(g.m.prefetch(FP16, { noModelStore: true }), undefined);
  });

  test('a legacy-named selected model with files missing starts a download once; a failure reaches the engine record', async () => {
    const h = harness({ selected: { engine: 'webgpu', modelId: 'webgpu-legacy-fx' } });
    const failures = [];
    h.engine.noteDownloadFailed = (f) => failures.push(f);
    const p = h.m.prefetch(FP16);
    assert.ok(p);
    assert.strictEqual(h.m.prefetch(FP16), undefined, 'single start');
    await p;
    assert.strictEqual(failures[0].modelId, 'webgpu-legacy-fx');
  });
});

// ── Persistence: zero network, choice survives a restart ──

/** Make the shipped v2 model's files for `variant` exist at their exact sizes (sparse). */
function plantV2(root, variant) {
  const v2 = legacyRow(shipped);
  const files = shipped.filesFor(v2.id, variant);
  fs.mkdirSync(root, { recursive: true });
  for (const f of files) {
    const p = path.join(root, f.store);
    fs.writeFileSync(p, '');
    fs.truncateSync(p, f.bytes);
  }
  return { v2, files };
}

const STATE_FILE = path.join(userData, 'engine-state.json');
const writeState = (s) => fs.writeFileSync(STATE_FILE, JSON.stringify(s));

/** A relaunch: a NEW engine manager restoring from disk, a NEW model-ipc over the same root. */
async function relaunch({ root, remote = [], registry = shipped }) {
  const engine = new EngineManager();
  engine.webgpuAdapter.probeGpuCapability = async () => 'available';
  const fetches = [];
  const downloads = [];
  await engine.initializeAndSignalReady();
  const m = createModelIpc({
    root, engine, registry,
    fetchImpl: () => { fetches.push(1); throw new Error('relaunch must not touch the network'); },
    startServer: async () => ({ port: 1 }),
    urlFor: (n) => `http://127.0.0.1:1/${n}`,
    installerOverrides: { download: async (...a) => { downloads.push(a[0]); throw new Error('relaunch must not download'); } },
  });
  engine.remoteAdapter.listModels = async () => remote;
  return { engine, m, fetches, downloads };
}

describe('persistence: a relaunch with the files on disk and a saved choice makes no network call', () => {
  beforeEach(() => { for (const f of fs.readdirSync(userData)) fs.rmSync(path.join(userData, f), { recursive: true, force: true }); });

  test('v2 files + a v2 engine-state.json: adopt, launch check, ensure and prefetch use zero downloads and zero fetches', async () => {
    const root = tmp();
    const { v2 } = plantV2(root, 'fp16');
    writeState({ rev: 4, engine: 'webgpu', modelId: v2.id, gpu: 'usable' });

    const r = await relaunch({ root });
    assert.strictEqual(r.engine.state.modelId, v2.id, 'the saved choice survived the restart');
    assert.strictEqual(r.engine.state.engine, 'webgpu');

    const adopted = r.m.adopt();
    assert.deepStrictEqual(adopted.adopted, [`${v2.id}/fp16`]);
    assert.strictEqual(modelInstalls.getRecord(root, v2.id, 'fp16').record.adopted, true);

    assert.strictEqual(r.m.launchCheck().ok, true);
    const ensured = await r.m.ensure('fp16', v2.id);
    assert.strictEqual(ensured.success, true);
    assert.ok(ensured.urls.encoderUrl && ensured.urls.decoderUrl && ensured.urls.tokenizerUrl);
    assert.strictEqual(r.m.prefetch({ backend: 'webgpu-hybrid', encoderQuant: 'fp16' }), undefined);
    const again = await r.m.ensure('fp16');
    assert.strictEqual(again.success, true, 'no model id still means the v2 model');

    assert.strictEqual(r.fetches.length, 0, 'no fetch');
    assert.strictEqual(r.downloads.length, 0, 'no download');
    assert.strictEqual(r.engine.state.modelId, v2.id);

    const second = await relaunch({ root });
    second.m.adopt();
    assert.strictEqual(second.m.launchCheck().ok, true);
    await second.m.ensure('fp16', v2.id);
    assert.strictEqual(second.fetches.length + second.downloads.length, 0, 'a second relaunch is just as quiet');
  });

  test('damaged v2 files at launch: the catalog says so, the choice stays, nothing is fetched until the user asks', async () => {
    const root = tmp();
    const { v2, files } = plantV2(root, 'fp16');
    writeState({ rev: 4, engine: 'webgpu', modelId: v2.id, gpu: 'usable' });
    const first = await relaunch({ root });
    first.m.adopt();
    fs.truncateSync(path.join(root, files[0].store), 10);

    const r = await relaunch({ root });
    r.m.adopt();
    const check = r.m.launchCheck();
    assert.strictEqual(check.ok, false);
    const cat = await r.m.catalog();
    assert.strictEqual(cat.models.find((e) => e.id === v2.id).state, 'damaged');
    assert.strictEqual(r.engine.state.modelId, v2.id, 'a damaged selection is never switched away from');
    assert.strictEqual(r.fetches.length + r.downloads.length, 0);
    assert.ok(fs.existsSync(path.join(root, files[0].store)), 'nothing deleted');
  });

  test('the saved choice survives a restart for the local group', async () => {
    const root = tmp();
    const local = shipped.forEngine('local').find((x) => !x.bundled && x.status !== 'unavailable');
    for (const id of [shipped.forEngine('local').find((x) => x.bundled).id, local.id]) {
      writeState({ rev: 2, engine: 'local', modelId: id });
      const r = await relaunch({ root });
      assert.strictEqual(r.engine.state.engine, 'local');
      assert.strictEqual(r.engine.state.modelId, id);
      const cat = await r.m.catalog();
      assert.strictEqual(cat.selected.modelId, id);
      assert.strictEqual(cat.models.filter((e) => e.selected).length, 1);
      r.m.launchCheck();
      assert.strictEqual(r.engine.state.modelId, id, 'the launch check never changes it');
      assert.strictEqual(r.fetches.length + r.downloads.length, 0);
    }
  });

  test('the saved choice survives a restart for the webgpu group, including a non-default GPU model', async () => {
    const root = tmp();
    const others = shipped.forEngine('webgpu').filter((x) => x.status === 'unproven');
    assert.ok(others.length > 0);
    for (const id of [legacyRow(shipped).id, others[0].id]) {
      writeState({ rev: 2, engine: 'webgpu', modelId: id, gpu: 'usable' });
      const r = await relaunch({ root });
      assert.strictEqual(r.engine.state.engine, 'webgpu');
      assert.strictEqual(r.engine.state.modelId, id);
      r.m.launchCheck();
      assert.strictEqual(r.engine.state.modelId, id);
      const cat = await r.m.catalog();
      assert.strictEqual(cat.models.find((e) => e.id === id).selected, true);
      assert.strictEqual(r.fetches.length + r.downloads.length, 0, 'a missing selected model is marked, not fetched');
    }
  });

  test('a non-default GPU model with every file on disk: ensure() (what the renderer calls on every launch) makes zero fetches', async () => {
    for (const row of shipped.forEngine('webgpu').filter((x) => x.status === 'unproven')) {
      const root = tmp();
      const variant = Object.keys(row.variants)[0];
      // Every file, exactly sized when the registry knows the size, sparse otherwise.
      for (const f of manifestFromRow(row)[variant]) {
        const p = storePath(root, f.name);
        fs.mkdirSync(path.dirname(p), { recursive: true });
        fs.writeFileSync(p, '');
        fs.truncateSync(p, f.bytes ?? 4096);
      }
      writeState({ rev: 2, engine: 'webgpu', modelId: row.id, gpu: 'usable' });
      const r = await relaunch({ root });
      r.m.launchCheck();
      const ensured = await r.m.ensure(variant, row.id);
      assert.strictEqual(ensured.success, true, `${row.id}: ${ensured.error}`);
      assert.strictEqual(r.fetches.length + r.downloads.length, 0, `${row.id}: a fully present model is not fetched`);
      assert.strictEqual(r.engine.state.modelId, row.id);
    }
  });

  test('S1: an fp32-only GPU row asked for fp16 answers with its own variant, spec and loader options', async () => {
    // The Fluid Pro GPU row (fp32 only) is unavailable in 3.2.3, so this test makes it selectable in its own copy of the registry.
    const doc = JSON.parse(JSON.stringify(require('../app/stt/model-registry.json')));
    const src = doc.models.find((x) => x.id === 'webgpu-fluid-speech-pro');
    Object.assign(src, { status: 'unproven', statusReason: 'Fixture: selectable for this test.' });
    for (const k of ['shortReason', 'blocked', 'blockerSource']) delete src[k];
    const fixtureReg = createRegistry(doc);
    const row = fixtureReg.forEngine('webgpu').find((x) => !x.legacyNames && Object.keys(x.variants || {}).join() === 'fp32' && x.loaderOptions && x.loaderOptions.encoderQuant);
    assert.ok(row, 'the Fluid GPU row publishes fp32 only');
    const root = tmp();
    for (const f of manifestFromRow(row).fp32) {
      const p = storePath(root, f.name);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, '');
      fs.truncateSync(p, f.bytes ?? 4096);
    }
    writeState({ rev: 2, engine: 'webgpu', modelId: row.id, gpu: 'usable' });
    const r = await relaunch({ root, registry: fixtureReg });
    r.m.launchCheck();
    const ensured = await r.m.ensure('fp16', row.id);
    assert.strictEqual(ensured.success, true, ensured.error);
    assert.strictEqual(ensured.variant, 'fp32');
    assert.strictEqual(ensured.spec.variant, 'fp32');
    assert.strictEqual(ensured.spec.loaderOptions.encoderQuant, 'fp32');
    assert.strictEqual(r.fetches.length + r.downloads.length, 0);
  });

  test('the saved choice survives a restart for the remote group, listed even when the server is silent', async () => {
    const root = tmp();
    writeState({ rev: 2, engine: 'remote', modelId: 'some-server-model' });
    const r = await relaunch({ root, remote: [] });
    assert.strictEqual(r.engine.state.engine, 'remote');
    assert.strictEqual(r.engine.state.modelId, 'some-server-model');
    assert.strictEqual(r.m.launchCheck().checked, false);
    await r.m.catalog();
    await r.m.refreshRemote();
    const cat = await r.m.catalog();
    const sel = cat.groups.remote.find((e) => e.id === 'some-server-model');
    assert.ok(sel && sel.selected && sel.reachable === false);
    assert.strictEqual(r.fetches.length + r.downloads.length, 0);
    const live = await relaunch({ root, remote: [{ id: 'some-server-model', label: 'S' }, { id: 'another' }] });
    await live.m.catalog();
    await live.m.refreshRemote();
    assert.deepStrictEqual((await live.m.catalog()).groups.remote.map((e) => e.id), ['some-server-model', 'another']);
  });
});

// ── Picker v2: compact names, details, no unproven gate, re-download, log lines ──

describe('picker v2: short names and details', () => {
  test('every catalog entry carries `short` and a `details` object with the agreed keys', async () => {
    const h = harness();
    const { data } = await h.call('model:catalog');
    for (const e of data.models.filter((x) => x.group !== 'remote')) {
      assert.strictEqual(typeof e.short, 'string', e.id);
      assert.deepStrictEqual(Object.keys(e.details).sort(), [
        'dir', 'installedAt', 'licence', 'requires', 'sizeBytes', 'sizeOnDisk', 'source', 'sourceNote', 'status', 'statusReason', 'version',
      ], e.id);
    }
    const e = entry(data, 'webgpu-fx');
    assert.strictEqual(e.short, 'GPU one');
    assert.strictEqual(e.details.source, 'mirror');
    assert.strictEqual(e.details.sizeBytes, 60);
    assert.strictEqual(e.details.sizeOnDisk, 0);
    assert.strictEqual(e.details.installedAt, null);
    assert.strictEqual(e.details.licence, 'CC-BY-4.0 · Fixture by Nobody');
    assert.strictEqual(e.details.status, 'ready');
    assert.strictEqual(entry(data, 'local-bundled-fx').details.source, 'bundled');
  });

  test('the folder is the %LOCALAPPDATA% form: no absolute path and no user name in details or in the log', async () => {
    const h = harness();
    await h.call('model:install', 'webgpu-fx', 'fp16', { wait: true });
    await h.call('model:install', 'local-dl-fx', 'int8', { wait: true });
    const { data } = await h.call('model:catalog');
    assert.strictEqual(entry(data, 'webgpu-fx').details.dir, '%LOCALAPPDATA%\\mvp-echo-toolbar\\models');
    assert.strictEqual(entry(data, 'local-dl-fx').details.dir, '%LOCALAPPDATA%\\mvp-echo-toolbar\\models\\cpu\\cpufx');
    assert.strictEqual(entry(data, 'local-dl-fx').details.sizeOnDisk, 30);
    assert.ok(entry(data, 'webgpu-fx').details.installedAt, 'the install date comes from the record');
    const everything = JSON.stringify(data) + h.logs.join('\n');
    assert.ok(!everything.includes(h.root), 'the absolute models path never reaches details or the log');
    assert.ok(!everything.includes(os.userInfo().username) || os.userInfo().username.length < 3, 'no user name');
  });

  test('a source pinned to a Hugging Face revision says so by repo and short revision, never a URL', async () => {
    const reg = createRegistry({ models: [row({
      id: 'webgpu-hf-fx', engine: 'webgpu', label: 'HF', storeKey: 'hf', mirror: null, defaultVariant: 'fp16',
      upstream: { repo: 'someone/model', revision: 'abcdef0123456789abcdef0123456789abcdef01' },
      variants: { fp16: { files: gpuFiles() } },
    })] });
    const { data } = await harness({ registry: reg }).call('model:catalog');
    const d = entry(data, 'webgpu-hf-fx').details;
    assert.strictEqual(d.source, 'huggingface');
    assert.strictEqual(d.sourceNote, 'someone/model@abcdef0');
  });
});

describe('picker v2: unproven rows behave like ready rows', () => {
  test('install of an unproven row needs no confirm and succeeds like a ready one', async () => {
    const h = harness();
    const r = await h.call('model:install', 'webgpu-other-fx', 'fp16', { wait: true });
    assert.strictEqual(r.success, true, r.error);
    assert.strictEqual(h.downloads.length, 3);
    const e = entry((await h.call('model:catalog')).data, 'webgpu-other-fx');
    assert.strictEqual(e.state, 'installed');
    assert.ok(!('confirm' in e));
  });

  test('ensure of an installed unproven row serves it without a request, like a ready row', async () => {
    const h = harness({ selected: { engine: 'webgpu', modelId: 'webgpu-other-fx' } });
    await h.call('model:install', 'webgpu-other-fx', 'fp16', { wait: true });
    h.downloads.length = 0;
    const r = await h.m.ensure('fp16', 'webgpu-other-fx');
    assert.strictEqual(r.success, true, r.error);
    assert.strictEqual(h.downloads.length + h.fetches.length, 0);
  });

  test('an unavailable row is still refused, with its code and reason', async () => {
    const h = harness();
    const r = await h.call('model:install', 'webgpu-gone-fx', 'fp16');
    assert.strictEqual(r.success, false);
    assert.ok(r.code);
    const via = await h.m.installer.install('webgpu-gone-fx', 'fp16');
    assert.strictEqual(via.code, 'NOT_INSTALLABLE');
    assert.match(via.error, /Needs a runtime we do not ship/);
  });

  test('a row with no source is refused with NOT_MIRRORED, unproven or not', async () => {
    const reg = createRegistry({ models: [row({
      id: 'webgpu-nosrc-fx', engine: 'webgpu', label: 'No source', storeKey: 'ns', status: 'unproven', statusReason: 'x', mirror: null,
      upstream: { repo: 'a/b', revision: null }, defaultVariant: 'fp16', variants: { fp16: { files: gpuFiles() } },
    })] });
    const h = harness({ registry: reg });
    const r = await h.call('model:install', 'webgpu-nosrc-fx', 'fp16', { wait: true });
    assert.strictEqual(r.success, false);
    assert.strictEqual(r.code, 'NOT_MIRRORED');
    assert.match(r.error, /not mirrored yet/);
    assert.strictEqual(h.downloads.length, 0);
  });
});

describe('picker v2: model:install {force:true} (Re-download)', () => {
  const sha = (n) => require('crypto').createHash('sha256').update(Buffer.alloc(n, 7)).digest('hex');
  const shaRow = () => createRegistry({ models: [row({
    id: 'webgpu-redl-fx', engine: 'webgpu', label: 'Redl', storeKey: 'rd', defaultVariant: 'fp16',
    variants: { fp16: { files: gpuFiles().map((f) => ({ ...f, sha256: sha(f.bytes) })) } },
  }), ...FIXTURE.models] });

  /** Downloader that records what existed when it was called and what it was asked to write. */
  function spyDownload(seen, { fill = 9, fail = false } = {}) {
    return async (url, dest, o) => {
      const final = dest.replace(/\.redl$/, '');
      seen.push({ dest, sha256: o.sha256, workingExisted: fs.existsSync(final), workingBytes: fs.existsSync(final) ? fs.readFileSync(final)[0] : null });
      if (fail) throw Object.assign(new Error('network down'), { code: 'ECONNRESET' });
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, Buffer.alloc(o.expectedBytes, fill));
    };
  }
  const bytesOf = (root, name) => fs.readFileSync(path.join(root, name))[0];

  test('every file is fetched again to a temporary name, sha-checked, and renamed over; the working file is never deleted first', async () => {
    const seen = [];
    const h = harness({ registry: shaRow() });
    await h.call('model:install', 'webgpu-redl-fx', 'fp16', { wait: true });
    assert.strictEqual(bytesOf(h.root, 'rd__enc.onnx'), 7);
    // a second harness over the same root, with a downloader that spies
    const registry = shaRow();
    const m2 = createModelIpc({
      root: h.root, registry, engine: { state: { engine: 'local', modelId: 'local-bundled-fx' }, reportDownloadProgress() {} },
      fetchImpl: () => { throw new Error('no network'); }, log: () => {},
      installerOverrides: { download: spyDownload(seen), downloadMulti: spyDownload(seen) },
    });
    const r = await m2.install('webgpu-redl-fx', 'fp16', { wait: true, force: true });
    assert.strictEqual(r.success, true, r.error);
    assert.strictEqual(seen.length, 3, 'all three files, though all were complete');
    for (const s of seen) {
      assert.match(s.dest, /\.redl$/, 'downloaded beside the working file');
      assert.strictEqual(s.workingExisted, true, 'the working file was still there while the new one downloaded');
      assert.strictEqual(s.workingBytes, 7);
      assert.match(s.sha256, /^[0-9a-f]{64}$/, 'the row sha256 is checked by the downloader before the rename');
    }
    assert.strictEqual(bytesOf(h.root, 'rd__enc.onnx'), 9, 'renamed over the old file');
    assert.deepStrictEqual(fs.readdirSync(h.root).filter((n) => /\.(redl|part)$/.test(n)), []);
    assert.ok(modelInstalls.getRecord(h.root, 'webgpu-redl-fx', 'fp16').record.installedAt);
  });

  test('without force the same call downloads nothing (complete files are reused)', async () => {
    const h = harness({ registry: shaRow() });
    await h.call('model:install', 'webgpu-redl-fx', 'fp16', { wait: true });
    h.downloads.length = 0;
    const r = await h.call('model:install', 'webgpu-redl-fx', 'fp16', { wait: true });
    assert.strictEqual(r.success, true);
    assert.strictEqual(h.downloads.length, 0);
  });

  test('a failed re-download leaves the model, its files and its record exactly as they were', async () => {
    const seen = [];
    const h = harness({ registry: shaRow() });
    await h.call('model:install', 'webgpu-redl-fx', 'fp16', { wait: true });
    const before = modelInstalls.getRecord(h.root, 'webgpu-redl-fx', 'fp16').record;
    const m2 = createModelIpc({
      root: h.root, registry: shaRow(), engine: { state: { engine: 'local', modelId: 'local-bundled-fx' }, reportDownloadProgress() {}, remoteAdapter: { listModels: async () => [] } },
      fetchImpl: () => { throw new Error('no network'); }, log: () => {},
      installerOverrides: { download: spyDownload(seen, { fail: true }), downloadMulti: spyDownload(seen, { fail: true }), retryDelayMs: 0, sleep: async () => {} },
    });
    const r = await m2.install('webgpu-redl-fx', 'fp16', { wait: true, force: true });
    assert.strictEqual(r.success, false);
    assert.strictEqual(bytesOf(h.root, 'rd__enc.onnx'), 7, 'the working file is untouched');
    assert.deepStrictEqual(modelInstalls.getRecord(h.root, 'webgpu-redl-fx', 'fp16').record, before);
    assert.deepStrictEqual(fs.readdirSync(h.root).filter((n) => /\.(redl|part)$/.test(n)), []);
    const e = entry(await m2.catalog().then((c) => ({ models: c.models })), 'webgpu-redl-fx');
    assert.strictEqual(e.state, 'installed', 'still a working model');
    assert.ok(e.error, 'the reason rides along for the row');
    assert.ok(!e.actions.includes('repair'));
  });

  test('a stale temporary file from an earlier crash is not mistaken for a finished download', async () => {
    const seen = [];
    const h = harness({ registry: shaRow() });
    await h.call('model:install', 'webgpu-redl-fx', 'fp16', { wait: true });
    fs.writeFileSync(path.join(h.root, 'rd__enc.onnx.redl'), Buffer.alloc(30, 1));
    let sawStale = null;
    const dl = async (url, dest, o) => { if (dest.endsWith('enc.onnx.redl')) sawStale = fs.existsSync(dest); return spyDownload(seen)(url, dest, o); };
    const m2 = createModelIpc({
      root: h.root, registry: shaRow(), engine: { state: { engine: 'local', modelId: 'local-bundled-fx' }, reportDownloadProgress() {} },
      fetchImpl: () => { throw new Error('no network'); }, log: () => {},
      installerOverrides: { download: dl, downloadMulti: dl },
    });
    assert.strictEqual((await m2.install('webgpu-redl-fx', 'fp16', { wait: true, force: true })).success, true);
    assert.strictEqual(sawStale, false);
    assert.strictEqual(bytesOf(h.root, 'rd__enc.onnx'), 9);
  });

  test('the selected model cannot be re-downloaded in place; nothing is fetched', async () => {
    const h = harness({ registry: shaRow(), selected: { engine: 'webgpu', modelId: 'webgpu-redl-fx' } });
    await h.call('model:install', 'webgpu-redl-fx', 'fp16', { wait: true });
    h.downloads.length = 0;
    const r = await h.call('model:install', 'webgpu-redl-fx', 'fp16', { wait: true, force: true });
    assert.strictEqual(r.success, false);
    assert.strictEqual(r.code, 'SELECTED');
    assert.strictEqual(h.downloads.length, 0);
  });

  test('force on the bundled model is refused', async () => {
    const h = harness();
    const r = await h.call('model:install', 'local-bundled-fx', 'int8', { wait: true, force: true });
    assert.strictEqual(r.success, false);
    assert.strictEqual(r.code, 'BUNDLED');
  });

  test('an installed, non-selected, non-bundled row offers Re-download and Remove; the selected one offers neither', async () => {
    const h = harness({ registry: shaRow() });
    await h.call('model:install', 'webgpu-redl-fx', 'fp16', { wait: true });
    const e = entry((await h.call('model:catalog')).data, 'webgpu-redl-fx');
    assert.ok(e.actions.includes('redownload') && e.actions.includes('remove'));
    const sel = harness({ registry: shaRow(), selected: { engine: 'webgpu', modelId: 'webgpu-redl-fx' } });
    await sel.call('model:install', 'webgpu-redl-fx', 'fp16', { wait: true });
    const e2 = entry((await sel.call('model:catalog')).data, 'webgpu-redl-fx');
    assert.ok(!e2.actions.includes('redownload') && !e2.actions.includes('remove'));
  });
});

describe('picker v2: one detail log line per select, install and remove', () => {
  test('install logs one line with ids and byte counts, and a failed one logs its code', async () => {
    const h = harness();
    await h.call('model:install', 'webgpu-fx', 'fp16', { wait: true });
    await settle();
    const lines = h.logs.filter((l) => l.startsWith('Model install:'));
    assert.strictEqual(lines.length, 1);
    assert.match(lines[0], /id=webgpu-fx variant=fp16 source=mirror \(.*\) size=60 onDisk=60 dir=%LOCALAPPDATA%\\mvp-echo-toolbar\\models version=1 installed=\d{4}-.* licence=CC-BY-4.0 status=ready/);
    const bad = harness({ download: async () => { throw Object.assign(new Error('boom'), { code: 'SHA_MISMATCH' }); } });
    await bad.call('model:install', 'webgpu-fx', 'fp16', { wait: true });
    await settle();
    assert.ok(bad.logs.some((l) => /^Model install failed: id=webgpu-fx variant=fp16 code=SHA_MISMATCH/.test(l)), bad.logs.join('\n'));
  });

  test('remove logs one line with the file count and freed bytes', async () => {
    const h = harness();
    await h.call('model:install', 'webgpu-fx', 'fp16', { wait: true });
    const r = await h.call('model:remove', 'webgpu-fx', 'fp16');
    assert.strictEqual(r.success, true);
    const lines = h.logs.filter((l) => l.startsWith('Model remove:'));
    assert.strictEqual(lines.length, 1);
    assert.match(lines[0], /id=webgpu-fx variant=fp16 files=3 freed=60 dir=%LOCALAPPDATA%/);
  });

  test('a successful switch logs one select line; a refused one logs none; a server model logs its id only', async () => {
    const h = harness();
    h.engine.switchModel = async (id) => (id === 'webgpu-gone-fx' ? { success: false, error: 'no' } : { success: true, modelId: id });
    h.m.watchSelection();
    h.m.watchSelection(); // idempotent
    await h.engine.switchModel('webgpu-fx');
    await h.engine.switchModel('webgpu-gone-fx');
    await h.engine.switchModel('some-server-model');
    const lines = h.logs.filter((l) => l.startsWith('Model select:'));
    assert.strictEqual(lines.length, 2);
    assert.match(lines[0], /^Model select: id=webgpu-fx variant=fp16 source=mirror/);
    assert.strictEqual(lines[1], 'Model select: id=some-server-model (server model)');
    assert.ok(!h.logs.join('\n').includes(h.root));
  });
});


// ── The server list never blocks the picker ──

describe('model:catalog with a server that never answers', () => {
  const never = () => new Promise(() => {});
  function slowHarness(extra = {}) {
    const h = harness({ selected: { engine: 'remote', modelId: 'srv-a' }, ...extra });
    h.engine.remoteAdapter.endpointUrl = 'http://127.0.0.1:9';
    h.engine.remoteAdapter.listModels = never;
    return h;
  }
  const rebuild = (h, ms) => {
    const m = createModelIpc({
      root: h.root, registry: createRegistry(FIXTURE), engine: h.engine, remoteRefreshMs: ms,
      fetchImpl: () => { throw new Error('no network'); }, broadcast: (c, p) => h.pushes.push([c, p]),
      startServer: async () => ({ port: 1 }), urlFor: (n) => n,
    });
    const handlers = new Map();
    m.register({ handle: (c, fn) => handlers.set(c, fn) });
    return { m, call: (c, ...a) => handlers.get(c)({}, ...a) };
  };

  test('answers at once with every local row, the saved server choice and a checking state', async () => {
    const h = slowHarness();
    const t0 = Date.now();
    const { data } = await h.call('model:catalog');
    assert.ok(Date.now() - t0 < 500, `took ${Date.now() - t0} ms`);
    assert.strictEqual(data.groups.local.length + data.groups.webgpu.length, 6 - 0, 'every CPU and GPU row is there');
    assert.strictEqual(data.remote.state, 'checking');
    assert.deepStrictEqual(data.groups.remote.map((e) => [e.id, e.selected, e.reachable]), [['srv-a', true, true]]);
  });

  test('gives up after the short deadline, says unreachable, and pushes model:catalog-changed once', async () => {
    const h = slowHarness();
    const r = rebuild(h, 30);
    await r.call('model:catalog');
    await new Promise((res) => setTimeout(res, 120));
    const changed = h.pushes.filter(([c, p]) => c === CATALOG_CHANGED && p.state === 'remote');
    assert.strictEqual(changed.length, 1);
    const { data } = await r.call('model:catalog');
    assert.strictEqual(data.remote.state, 'unreachable');
    assert.strictEqual(data.groups.remote[0].reachable, false);
    assert.strictEqual(data.groups.local.length + data.groups.webgpu.length, 6);
    await r.call('model:catalog');
    assert.strictEqual(h.pushes.filter(([c, p]) => c === CATALOG_CHANGED && p.state === 'remote').length, 1, 'an unchanged answer pushes nothing (no refetch loop)');
  });

  test('the last successful list stays in the picker while a later refresh hangs; a late answer still updates it', async () => {
    const h = harness({ selected: { engine: 'local', modelId: 'local-bundled-fx' }, remote: [{ id: 'srv-a', label: 'A' }] });
    h.engine.remoteAdapter.endpointUrl = 'http://127.0.0.1:9';
    const m = createModelIpc({
      root: h.root, registry: createRegistry(FIXTURE), engine: h.engine, remoteRefreshMs: 30, remoteStaleMs: 0,
      fetchImpl: () => { throw new Error('no network'); }, broadcast: () => {}, startServer: async () => ({ port: 1 }), urlFor: (n) => n,
    });
    await m.catalog();
    await m.refreshRemote();
    assert.deepStrictEqual((await m.catalog()).groups.remote.map((e) => e.id), ['srv-a']);
    h.engine.remoteAdapter.listModels = () => new Promise((res) => setTimeout(() => res([{ id: 'srv-b' }]), 100));
    await new Promise((res) => setTimeout(res, 5));
    const t0 = Date.now();
    const during = await m.catalog();                 // stale -> starts a refresh, does not wait for it
    assert.ok(Date.now() - t0 < 50);
    assert.deepStrictEqual(during.groups.remote.map((e) => e.id), ['srv-a'], 'the cached list is served');
    await new Promise((res) => setTimeout(res, 60));
    assert.strictEqual((await m.catalog()).remote.state, 'unreachable', 'gave up after the short deadline');
    await new Promise((res) => setTimeout(res, 120));
    const late = await m.catalog();
    assert.strictEqual(late.remote.state, 'ready');
    assert.deepStrictEqual(late.groups.remote.map((e) => e.id), ['srv-b']);
  });

  const serverRig = (selected) => {
    const h = harness({ selected, remote: [] });
    h.engine.remoteAdapter.endpointUrl = '10.0.0.1:1';
    const m = createModelIpc({
      root: h.root, registry: createRegistry(FIXTURE), engine: h.engine, remoteRefreshMs: 30,
      fetchImpl: () => { throw new Error('no network'); }, broadcast: () => {}, startServer: async () => ({ port: 1 }), urlFor: (n) => n,
    });
    const picked = [];
    m.setSelection({ jobs: () => ({}), snapshot: () => ({ pending: null }), select: (id) => { picked.push(id); return { accepted: true }; } });
    const offer = (...ids) => { h.engine.remoteAdapter.listModels = async () => ids.map((id) => ({ id, label: id })); };
    const settle = () => new Promise((res) => setTimeout(res, 10));
    const look = async () => { await m.catalog(); await settle(); const r = await m.catalog(); await settle(); return r; };
    return { h, m, picked, offer, look };
  };

  test('a key typed after the address, or a server that came up late, is asked again at once', async () => {
    const { h, offer, look } = serverRig({ engine: 'local', modelId: 'local-bundled-fx' });
    assert.strictEqual((await look()).remote.state, 'unreachable');
    offer('srv-a');
    assert.deepStrictEqual((await look()).groups.remote.map((e) => e.id), ['srv-a'], 'no 30 s wait after a failure');
    offer('srv-b');
    assert.deepStrictEqual((await look()).groups.remote.map((e) => e.id), ['srv-a'], 'a good answer is kept');
    h.engine.remoteAdapter.apiKey = 'new';
    assert.deepStrictEqual((await look()).groups.remote.map((e) => e.id), ['srv-b'], 'a new key asks again');
  });

  test('a key typed while an answer is awaited is not lost', async () => {
    const { h, m, offer } = serverRig({ engine: 'local', modelId: 'local-bundled-fx' });
    let answer;
    h.engine.remoteAdapter.listModels = () => new Promise((res) => { answer = res; });
    await m.catalog();
    await new Promise((res) => setTimeout(res, 5));
    h.engine.remoteAdapter.apiKey = 'new';
    offer('srv-a');
    await m.catalog();
    answer([]);
    await new Promise((res) => setTimeout(res, 10));
    assert.deepStrictEqual((await m.catalog()).groups.remote.map((e) => e.id), ['srv-a']);
  });

  test('a server restarted on another model: the toolbar follows its only model, and never leaves this PC for it', async () => {
    const there = serverRig({ engine: 'remote', modelId: 'server-old' });
    there.offer('server-new');
    await there.look();
    assert.deepStrictEqual(there.picked, ['server-new']);
    const two = serverRig({ engine: 'remote', modelId: 'server-old' });
    two.offer('server-new', 'server-other');
    await two.look();
    assert.deepStrictEqual(two.picked, [], 'with a choice, the choice is the user\'s');
    const here = serverRig({ engine: 'local', modelId: 'local-bundled-fx' });
    here.offer('server-new');
    await here.look();
    assert.deepStrictEqual(here.picked, []);
  });
});
