/**
 * `model:ensure` answers with the spec the renderer worker loads from, and its
 * failures say why (code). Uses the shipped registry on purpose: the promise is
 * about the real rows, found through the registry and never named here.
 */
const { test, describe, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { installElectronStub, silenceLogger } = require('../testkit/electron-stub');
installElectronStub();
silenceLogger();

const { createModelIpc } = require('../app/main/model-ipc');
const shipped = require('../app/stt/model-registry');
const { WebGpuModelManager } = require('../app/stt/webgpu-model-manager');

// Planted model files are real-sized sparse files; NTFS does not keep them sparse, so a test run on
// Windows CI fills the disk (ENOSPC) unless every temp dir is removed after each test.
const __dirs = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'mvp-ensure-')); __dirs.push(d); return d; };
afterEach(() => { for (const d of __dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
const v2 = shipped.list().find((r) => r.engine === 'webgpu' && r.legacyNames);
const phonon = shipped.list().find((r) => r.engine === 'webgpu' && r.variants && r.variants.fp16 && r.variants.fp32 && !r.legacyNames && r.status === 'experimental');
const stubRow = shipped.list().find((r) => r.engine === 'webgpu' && r.loader === 'whistle-js');

function plant(dir, row, variant) {
  fs.mkdirSync(dir, { recursive: true });
  for (const f of shipped.filesFor(row.id, variant)) {
    const p = path.join(dir, f.store);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, '');
    fs.truncateSync(p, f.bytes);
  }
}

function harness({ withAdapter = true, registry = shipped, files = true } = {}) {
  const root = tmp();
  if (files) plant(root, v2, 'fp16');
  const fetches = [];
  const starts = [];
  const manager = new WebGpuModelManager({ registry });
  const engine = {
    state: { engine: 'webgpu', modelId: v2.id },
    reportDownloadProgress() {},
    remoteAdapter: { listModels: async () => [] },
    ...(withAdapter ? { webgpuAdapter: { buildLoadSpec: (id, v, u) => manager.buildLoadSpec(id, v, u) } } : {}),
  };
  const m = createModelIpc({
    root, registry, engine,
    fetchImpl: () => { fetches.push(1); throw new Error('the network must not be touched'); },
    startServer: async () => { starts.push(1); return { port: 7 }; },
    urlFor: (n) => `http://127.0.0.1:7/${n}`,
  });
  return { root, m, fetches, starts };
}

describe('model:ensure answers with the load spec', () => {
  test('files present: success with spec, and the older urls/filenames fields kept', async () => {
    const h = harness();
    const r = await h.m.ensure('fp16', v2.id);
    assert.strictEqual(r.success, true);
    assert.strictEqual(r.spec.modelId, v2.id);
    assert.strictEqual(r.spec.loader, 'parakeet-js');
    assert.strictEqual(r.spec.variant, 'fp16');
    assert.deepStrictEqual(r.spec.urls, r.urls, 'the spec carries the very URLs the store made');
    assert.ok(r.urls.encoderUrl.startsWith('http://127.0.0.1:7/') && r.urls.decoderUrl && r.urls.tokenizerUrl);
    assert.ok(r.filenames.encoder && r.filenames.decoder);
    assert.deepStrictEqual(r.spec.filenames, r.filenames);
    assert.strictEqual(h.fetches.length, 0);
  });

  test('no model id still means the legacy model, and still carries a spec', async () => {
    const r = await harness().m.ensure('fp16');
    assert.strictEqual(r.success, true);
    assert.strictEqual(r.spec.modelId, v2.id);
  });

  test('an engine with no WebGPU adapter keeps the old answer, with no spec', async () => {
    const r = await harness({ withAdapter: false }).m.ensure('fp16', v2.id);
    assert.strictEqual(r.success, true);
    assert.strictEqual('spec' in r, false);
    assert.ok(r.urls.encoderUrl);
  });
});

describe('a GPU without shader-f16 asks for fp32 (switching-plan R9)', () => {
  const modelInstalls = require('../app/main/model-installs');
  function phononHarness({ consent }) {
    const root = tmp();
    plant(root, phonon, 'fp16');
    modelInstalls.writeRecord(root, phonon.id, 'fp16', {
      version: phonon.version ?? null,
      files: shipped.filesFor(phonon.id, 'fp16').map((f) => ({ store: f.store, bytes: f.bytes, sha256: null })),
      installedAt: new Date().toISOString(), source: 'test', verifiedAt: null, adopted: false, lastUsedAt: null,
    });
    const fetches = [];
    const logs = [];
    const manager = new WebGpuModelManager({ registry: shipped });
    const engine = {
      state: { engine: 'webgpu', modelId: phonon.id },
      reportDownloadProgress() {},
      remoteAdapter: { listModels: async () => [] },
      webgpuAdapter: { buildLoadSpec: (id, v, u) => manager.buildLoadSpec(id, v, u) },
    };
    const m = createModelIpc({
      root, registry: shipped, engine, log: (...a) => logs.push(a.join(' ')),
      fetchImpl: () => { fetches.push(1); throw new Error('the network must not be touched'); },
      startServer: async () => ({ port: 7 }),
      urlFor: (n) => `http://127.0.0.1:7/${n}`,
      mayInstall: () => consent,
    });
    return { m, fetches, logs };
  }

  test('the registry has a row with fp16 and fp32 to test with', () => {
    assert.ok(phonon, 'a two-variant, non-legacy row exists');
  });

  test('not being selected: ensure falls back to the installed variant, and says which', async () => {
    const h = phononHarness({ consent: false });
    const r = await h.m.ensure('fp32', phonon.id);
    assert.strictEqual(r.success, true);
    assert.strictEqual(r.variant, 'fp16');
    assert.strictEqual(r.fellBackFrom, 'fp32');
    assert.strictEqual(r.spec.variant, 'fp16');
    assert.strictEqual(h.fetches.length, 0, 'nothing is fetched behind the user\'s back');
    assert.ok(h.logs.some((l) => /no fp32 files; loading the installed fp16 variant instead/.test(l)));
  });

  test('being selected right now: the variant this GPU needs is fetched (the fetch stub is the only door)', async () => {
    const h = phononHarness({ consent: true });
    const r = await h.m.ensure('fp32', phonon.id);
    assert.strictEqual(r.success, false, 'the stubbed network refuses');
    assert.ok(h.fetches.length > 0, 'it tried to fetch fp32');
    assert.ok(h.logs.some((l) => /fetching the fp32 variant/.test(l)));
    assert.strictEqual(h.m.quantHint(), 'fp32', 'and the next select installs fp32 up front');
  });
});

describe('model:ensure failures carry a code', () => {
  test('a loader with no runtime: loader-unavailable, before the server starts or anything is fetched', async () => {
    assert.ok(stubRow, 'the registry has a row with a stub loader');
    // The row as a user could select it (experimental), so only its loader is missing.
    const selectable = { ...stubRow, status: 'experimental', statusReason: null };
    const registry = { ...shipped, get: (id) => (id === stubRow.id ? selectable : shipped.get(id)) };
    const h = harness({ files: false, registry });
    const r = await h.m.ensure(Object.keys(stubRow.variants)[0], stubRow.id);
    assert.strictEqual(r.success, false);
    assert.strictEqual(r.code, 'loader-unavailable');
    assert.ok(r.error);
    assert.strictEqual(h.starts.length, 0);
    assert.strictEqual(h.fetches.length, 0);
  });

  test('a row marked unavailable: model-unavailable', async () => {
    const gone = { ...v2, status: 'unavailable', statusReason: 'Retired for this test.' };
    const registry = { ...shipped, get: (id) => (id === v2.id ? gone : shipped.get(id)) };
    const h = harness({ registry });
    const r = await h.m.ensure('fp16', v2.id);
    assert.deepStrictEqual([r.success, r.code, r.error], [false, 'model-unavailable', 'Retired for this test.']);
    assert.strictEqual(h.fetches.length, 0);
  });

  test('an unknown model or variant: model-unavailable', async () => {
    const h = harness();
    assert.strictEqual((await h.m.ensure('fp16', 'webgpu-no-such')).code, 'model-unavailable');
    assert.strictEqual((await h.m.ensure('int3', v2.id)).code, 'model-unavailable');
  });

  test('files missing and the download fails: not-installed', async () => {
    const h = harness({ files: false });
    const r = await h.m.ensure('fp16', v2.id);
    assert.strictEqual(r.success, false);
    assert.strictEqual(r.code, 'not-installed');
    assert.ok(h.fetches.length > 0, 'the fetch stub was the only way out');
  });

  test('a damaged model (marked by the launch check) whose repair fails: damaged', async () => {
    const h = harness();
    h.m.adopt();
    const victim = shipped.filesFor(v2.id, 'fp16')[0];
    fs.truncateSync(path.join(h.root, victim.store), Math.max(1, victim.bytes - 1));
    assert.strictEqual(h.m.launchCheck().ok, false, 'the launch check marks it damaged');
    const r = await h.m.ensure('fp16', v2.id);
    assert.strictEqual(r.success, false);
    assert.strictEqual(r.code, 'damaged');
  });

  test('quitting stays transient and carries no code', async () => {
    const root = tmp();
    const q = createModelIpc({ root, registry: shipped, engine: { state: null, reportDownloadProgress() {} }, fetchImpl() {}, isQuitting: () => true });
    assert.deepStrictEqual(await q.ensure('fp16', v2.id), { success: false, error: 'app is quitting', transient: true });
  });
});
