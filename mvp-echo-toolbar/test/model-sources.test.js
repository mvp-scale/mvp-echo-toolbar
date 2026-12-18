/**
 * Step 1 review regressions (M1, M2, S1, S2, S5, S6): where a row's files come
 * from, and what "present" means for a file whose exact size is not recorded.
 *
 * The shipped registry is used on purpose for the unproven rows (that is
 * where the review found the faults); rows are found by their properties, not
 * named. A counting fetch stub proves the "zero network" claims.
 */

const { test, describe, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { installElectronStub, silenceLogger } = require('../testkit/electron-stub');
installElectronStub();
silenceLogger();

const shipped = require('../app/stt/model-registry');
const { createRegistry } = shipped;
const store = require('../app/main/model-store');
const modelInstalls = require('../app/main/model-installs');
const { createModelIpc } = require('../app/main/model-ipc');
const { createInstaller, CODES } = require('../app/main/model-installer');
const { buildLoadSpec } = require('../app/stt/adapters/loaders/webgpu-specs');

// Planted model files are real-sized sparse files; NTFS does not keep them sparse, so a test run on
// Windows CI fills the disk (ENOSPC) unless every temp dir is removed after each test.
const __dirs = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'mvp-src-')); __dirs.push(d); return d; };
afterEach(() => { for (const d of __dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
const V2 = shipped.list().find((r) => r.engine === 'webgpu' && r.legacyNames && !r.bundled);
const clone = (o) => JSON.parse(JSON.stringify(o));
/** A shipped unproven row as it was before its revision was pinned: no mirror, no source. */
const noSource = (row) => ({ ...clone(row), mirror: null, upstream: { ...row.upstream, revision: null } });
/** Installable rows whose files come from a pinned Hugging Face revision (no mirror, not an archive). */
const isPinnedRow = (r) => !r.bundled && !r.mirror && !store.archiveUrlOf(r) && ['unproven', 'ready'].includes(r.status)
  && Object.keys(r.variants).length > 0;
const unmirrored = (engine) => shipped.list().filter((r) => r.engine === engine && isPinnedRow(r)).map(noSource);
/** The shipped registry with every such row's revision unpinned (the "no source" case). */
const noSourceRegistry = createRegistry({ models: shipped.list().map((r) => (isPinnedRow(r) ? noSource(r) : r)) });
const hasNullBytes = (row) => Object.values(row.variants).some((v) => v.files.some((f) => f.bytes === null));
/** A row whose first file has an unknown size (what an unmeasured upstream looks like). */
function withNullBytes(row) {
  const r = clone(row);
  const v = Object.values(r.variants)[0];
  // Hashes cleared too: the fake downloader writes filler bytes, which cannot match a real sha256.
  for (const f of v.files) f.sha256 = null;
  v.files[0].bytes = null;
  v.files[0].note = 'exact bytes not recorded';
  return r;
}

/** Plant every file of a variant: exact size when known, 1234 bytes otherwise (sparse). */
function plant(root, row, variant) {
  for (const f of store.manifestFromRow(row)[variant]) {
    const p = store.storePath(root, f.name);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, '');
    fs.truncateSync(p, f.bytes ?? 1234);
  }
}

function ipcFor({ root = tmp(), registry = shipped, selected, download } = {}) {
  const fetches = [];
  const downloads = [];
  const engine = { state: selected || { engine: 'local', modelId: 'local-fast' }, reportDownloadProgress() {} };
  const fakeDl = download || (async (url, dest, o) => {
    downloads.push(url);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, Buffer.alloc(o.expectedBytes || 123, 5));
  });
  const m = createModelIpc({
    root, registry, engine,
    fetchImpl: async (u) => { fetches.push(u); throw new Error('offline'); },
    startServer: async () => ({ port: 1 }),
    urlFor: (n) => `http://127.0.0.1:1/${n}`,
    installerOverrides: { download: fakeDl, downloadMulti: fakeDl },
  });
  return { root, m, fetches, downloads, engine };
}

// ── M1 ──

describe('M1: a row with no source is never downloaded from the v2 release', () => {
  test('the shipped file has pinned-revision rows to test with, and each one is pinned to a revision (no row is source-less)', () => {
    assert.ok(unmirrored('webgpu').length > 0);
    assert.ok(unmirrored('local').length > 0);
    for (const row of shipped.list().filter(isPinnedRow)) {
      assert.match(row.upstream.revision, /^[0-9a-f]{40}$/, `${row.id} revision`);
      assert.strictEqual(store.sourceFor(row).kind, 'huggingface', row.id);
      assert.ok(store.sourceFor(row).base.endsWith(`/resolve/${row.upstream.revision}`), row.id);
      for (const v of Object.values(row.variants)) {
        for (const f of v.files) {
          assert.ok(Number.isInteger(f.bytes) && f.bytes > 0, `${row.id}/${f.name} bytes`);
          assert.match(f.sha256, /^[0-9a-f]{64}$/, `${row.id}/${f.name} sha256`);
        }
      }
    }
  });

  test('baseFor / sourceFor: v2 keeps its mirror; every other row without one has none', () => {
    const saved = process.env.MVP_MODEL_BASE;
    delete process.env.MVP_MODEL_BASE;
    try {
      assert.strictEqual(store.sourceFor(V2).kind, 'mirror');
      assert.strictEqual(store.baseFor(V2), store.DEFAULT_BASE);
      for (const row of [...unmirrored('webgpu'), ...unmirrored('local')]) {
        const base = store.baseFor(row);
        assert.notStrictEqual(base, store.DEFAULT_BASE, `${row.id} must not resolve to the v2 base`);
        assert.strictEqual(base, null, `${row.id} has no source`);
        assert.strictEqual(store.sourceFor(row).kind, 'none');
        assert.match(store.sourceFor(row).reason, /not mirrored yet: run npm run mirror-model/);
      }
    } finally {
      if (saved !== undefined) process.env.MVP_MODEL_BASE = saved;
    }
  });

  test('a custom MVP_MODEL_BASE keeps v2 flat, and gives every other row its own folder', () => {
    const saved = process.env.MVP_MODEL_BASE;
    process.env.MVP_MODEL_BASE = 'http://env.test/m';
    try {
      assert.strictEqual(store.baseFor(V2), 'http://env.test/m');
      const other = unmirrored('webgpu')[0];
      assert.strictEqual(store.baseFor(other), `http://env.test/m/${other.storeKey}`);
    } finally {
      if (saved === undefined) delete process.env.MVP_MODEL_BASE; else process.env.MVP_MODEL_BASE = saved;
    }
  });

  test('install of every unmirrored unproven row is refused with the reason and zero requests', async () => {
    for (const row of [...unmirrored('webgpu'), ...unmirrored('local')]) {
      const h = ipcFor({ registry: noSourceRegistry });
      for (const variant of Object.keys(row.variants)) {
        const r = await h.m.install(row.id, variant, { wait: true });
        assert.strictEqual(r.success, false, `${row.id}/${variant}`);
        assert.match(r.error, /not mirrored yet: run npm run mirror-model/);
        assert.strictEqual(r.code, CODES.NOT_MIRRORED);
      }
      assert.strictEqual(h.downloads.length + h.fetches.length, 0, `${row.id} fetched something`);
    }
  });

  test('ensure of an unmirrored GPU row with nothing installed is refused: no v2 URL is ever requested', async () => {
    for (const row of unmirrored('webgpu')) {
      const h = ipcFor({ registry: noSourceRegistry, selected: { engine: 'webgpu', modelId: row.id } });
      for (const variant of Object.keys(row.variants)) {
        const r = await h.m.ensure(variant, row.id);
        assert.strictEqual(r.success, false, `${row.id}/${variant}`);
        assert.ok(r.error);
      }
      assert.strictEqual(h.downloads.length + h.fetches.length, 0, `${row.id} fetched something`);
    }
  });

  test('ensure repairs an unmirrored row that has a record: refused with the reason, v2 files untouched', async () => {
    const row = unmirrored('webgpu')[0];
    const variant = Object.keys(row.variants)[0];
    const root = tmp();
    plant(root, row, variant);
    const h = ipcFor({ root, registry: noSourceRegistry, selected: { engine: 'webgpu', modelId: row.id } });
    const first = await h.m.ensure(variant, row.id); // complete on disk: records, no network
    assert.strictEqual(first.success, true);
    const victim = store.manifestFromRow(row)[variant].find((f) => typeof f.bytes === 'number');
    fs.rmSync(store.storePath(root, victim.name));
    const second = await h.m.ensure(variant, row.id);
    assert.strictEqual(second.success, false);
    assert.match(second.error, /not mirrored yet/);
    assert.strictEqual(h.downloads.length + h.fetches.length, 0);
  });

  test('a row pinned to an upstream revision downloads from that revision on Hugging Face, parts ignored', async () => {
    const row = {
      id: 'webgpu-hf-fx', engine: 'webgpu', loader: 'parakeet-js', status: 'unproven', statusReason: 'x',
      label: 'HF', publisher: 'P', languages: ['en'], version: '1', storeKey: 'hffx', defaultVariant: 'fp32',
      requires: {}, licence: { spdx: 'MIT', attribution: 'a', url: 'u', notice: 'n' },
      upstream: { repo: 'someone/some-model', revision: 'abc123' }, mirror: null,
      variants: { fp32: { files: [
        { name: 'enc.onnx', key: 'encoderUrl', bytes: 10, sha256: null },
        { name: 'enc.onnx.data', key: 'encoderDataUrl', parts: ['enc.onnx.data.part0', 'enc.onnx.data.part1'], bytes: 20, sha256: null },
      ] } },
    };
    assert.strictEqual(store.sourceFor(row).kind, 'huggingface');
    const urls = [];
    const root = tmp();
    const byId = { [row.id]: row };
    const dl = async (url, dest, o) => {
      urls.push(url);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, Buffer.alloc(o.expectedBytes, 1));
    };
    const installs = { recs: {}, get(k) { return this.recs[k] || null; }, set(k, v) { this.recs[k] = v; }, remove(k) { delete this.recs[k]; }, all() { return this.recs; } };
    const inst = createInstaller({ root, registry: { get: (id) => byId[id] || null }, installs, fetchImpl: () => { throw new Error('net'); }, download: dl, downloadMulti: dl, statfs: () => ({ bsize: 1, bavail: 1e12 }) });
    const r = await inst.install(row.id, 'fp32');
    assert.strictEqual(r.success, true);
    assert.deepStrictEqual(urls, [
      'https://huggingface.co/someone/some-model/resolve/abc123/enc.onnx',
      'https://huggingface.co/someone/some-model/resolve/abc123/enc.onnx.data',
    ]);
    assert.match(installs.recs[`${row.id}/fp32`].source, /^huggingface:/);
  });

  test('a row with a repo but no revision is not downloadable (an unpinned branch is not a source)', () => {
    const row = { ...unmirrored('webgpu')[0], upstream: { repo: 'someone/some-model', revision: null } };
    assert.strictEqual(store.sourceFor(row).kind, 'none');
    assert.strictEqual(store.sourceFor({ ...row, upstream: { repo: null, revision: 'abc' } }).kind, 'none');
  });

  test('the catalog entry says where the files come from', async () => {
    const h = ipcFor({ registry: noSourceRegistry });
    const cat = await h.m.catalog();
    const byId = (id) => cat.models.find((e) => e.id === id);
    assert.strictEqual(byId(V2.id).source, 'mirror');
    for (const row of unmirrored('webgpu')) assert.strictEqual(byId(row.id).source, 'none');
    // The shipped file: every unproven row is now downloadable from its pinned revision.
    const shippedCat = await ipcFor().m.catalog();
    for (const row of shipped.list().filter((r) => r.status === 'unproven')) {
      assert.strictEqual(shippedCat.models.find((e) => e.id === row.id).source, 'huggingface', row.id);
    }
    const pinned = {
      models: [{ ...unmirrored('webgpu')[0], id: 'webgpu-pinned-fx', storeKey: 'pinfx', upstream: { repo: 'a/b', revision: 'rev1' } }],
    };
    const h2 = ipcFor({ registry: createRegistry(pinned) });
    assert.strictEqual((await h2.m.catalog()).models.find((e) => e.id === 'webgpu-pinned-fx').source, 'huggingface');
  });
});

// ── M2 ──

describe('M2: a file with bytes:null is accepted when it exists and is not empty', () => {
  // No shipped row has an unknown size any more (the real sizes are pinned), so the
  // null-size behaviour is tested on shipped rows with one size blanked.
  const gpuNull = withNullBytes(shipped.list().find((r) => r.engine === 'webgpu' && r.status === 'unproven'));
  const nullVariant = Object.keys(gpuNull.variants).find((v) => gpuNull.variants[v].files.some((f) => f.bytes === null));
  const cpuNull = withNullBytes(shipped.list().find((r) => r.engine === 'local' && isPinnedRow(r)));
  const cpuVariant = Object.keys(cpuNull.variants)[0];
  const gpuReg = createRegistry({ models: [gpuNull] });
  const cpuReg = createRegistry({ models: [cpuNull] });

  test('GPU relaunch: every file on disk, a null-size file included, makes zero fetches', async () => {
    const root = tmp();
    plant(root, gpuNull, nullVariant);
    const h = ipcFor({ root, registry: gpuReg, selected: { engine: 'webgpu', modelId: gpuNull.id } });
    const r = await h.m.ensure(nullVariant, gpuNull.id);
    assert.strictEqual(r.success, true, r.error);
    assert.strictEqual(h.fetches.length + h.downloads.length, 0);
    // and again, as the next launch does
    const again = await ipcFor({ root, registry: gpuReg, selected: { engine: 'webgpu', modelId: gpuNull.id } }).m.ensure(nullVariant, gpuNull.id);
    assert.strictEqual(again.success, true);
  });

  test('an empty file where a null-size file belongs is NOT accepted', () => {
    const root = tmp();
    plant(root, gpuNull, nullVariant);
    const manifest = store.manifestFromRow(gpuNull);
    assert.strictEqual(store.isComplete(nullVariant, root, manifest), true);
    const nullFile = manifest[nullVariant].find((f) => f.bytes === null);
    fs.truncateSync(store.storePath(root, nullFile.name), 0);
    assert.strictEqual(store.isComplete(nullVariant, root, manifest), false);
  });

  test('isComplete and the managers agree: present + non-empty is enough', () => {
    const root = tmp();
    plant(root, cpuNull, cpuVariant);
    assert.strictEqual(store.isComplete(cpuVariant, root, store.manifestFromRow(cpuNull)), true);
    const { LocalModelManager } = require('../app/stt/local-model-manager');
    const mgr = new LocalModelManager({ registry: cpuReg, modelsRoot: root });
    assert.strictEqual(mgr.isModelDownloaded(cpuNull.id), true);
  });

  test('launch check accepts a record that holds null sizes, and still catches a missing or empty file', () => {
    const root = tmp();
    plant(root, cpuNull, cpuVariant);
    const record = {
      files: store.manifestFromRow(cpuNull)[cpuVariant].map((f) => ({ store: f.name, bytes: f.bytes, sha256: null })),
    };
    assert.strictEqual(modelInstalls.launchCheck(record, root).ok, true);
    const nullFile = record.files.find((f) => f.bytes === null);
    fs.truncateSync(store.storePath(root, nullFile.store), 0);
    assert.strictEqual(modelInstalls.launchCheck(record, root).ok, false);
    fs.rmSync(store.storePath(root, nullFile.store));
    assert.deepStrictEqual(modelInstalls.launchCheck(record, root).missing, [nullFile.store]);
  });

  test('CPU: install, relaunch, the card is NOT damaged, repair fetches nothing, a sha256 check is not a failure', async () => {
    const root = tmp();
    const mirrored = { models: [{ ...cpuNull, id: 'local-null-fx', storeKey: 'nullfx', mirror: { base: 'http://mirror.test/nullfx' } }] };
    const reg = createRegistry(mirrored);
    const h = ipcFor({ root, registry: reg });
    const first = await h.m.install('local-null-fx', cpuVariant, { wait: true });
    assert.strictEqual(first.success, true, first.error);
    const downloadsAfterInstall = h.downloads.length;
    assert.ok(downloadsAfterInstall > 0);

    const h2 = ipcFor({ root, registry: reg, selected: { engine: 'local', modelId: 'local-null-fx' } });
    assert.strictEqual(h2.m.launchCheck().ok, true, 'a healthy, fully present model is not damaged');
    const entry = (await h2.m.catalog()).models.find((e) => e.id === 'local-null-fx');
    assert.notStrictEqual(entry.state, 'damaged');
    assert.ok(!entry.actions.includes('repair'));
    const again = await h2.m.install('local-null-fx', cpuVariant, { wait: true });
    assert.strictEqual(again.success, true);
    assert.strictEqual(h2.downloads.length, 0, 'every file is present: nothing is re-downloaded');
    const v = await h2.m.installer.verify('local-null-fx', cpuVariant);
    assert.strictEqual(v.ok, true);
  });

  test('a fresh install records the real size seen on disk for a null-size file', async () => {
    const root = tmp();
    const reg = createRegistry({ models: [{ ...cpuNull, id: 'local-null-fx', storeKey: 'nullfx', mirror: { base: 'http://mirror.test/nullfx' } }] });
    const h = ipcFor({ root, registry: reg });
    await h.m.install('local-null-fx', cpuVariant, { wait: true });
    const rec = modelInstalls.getRecord(root, 'local-null-fx', cpuVariant).record;
    for (const f of rec.files) {
      assert.strictEqual(typeof f.bytes, 'number', `${f.store} has a recorded size`);
      assert.strictEqual(f.bytes, fs.statSync(store.storePath(root, f.store)).size);
    }
  });

  test('verify of a null-size, null-sha file says "size/sha not recorded", not damaged; a missing file still is', async () => {
    const root = tmp();
    const reg = createRegistry({ models: [{ ...cpuNull, id: 'local-null-fx', storeKey: 'nullfx', mirror: { base: 'http://mirror.test/nullfx' } }] });
    const row = reg.get('local-null-fx');
    plant(root, row, cpuVariant);
    const files = store.manifestFromRow(row)[cpuVariant].map((f) => ({ store: f.name, bytes: f.bytes, sha256: null }));
    modelInstalls.writeRecord(root, row.id, cpuVariant, { version: '1', files, installedAt: 'x', source: 'x', verifiedAt: null, adopted: false, lastUsedAt: null });
    const h = ipcFor({ root, registry: reg });
    const v = await h.m.installer.verify(row.id, cpuVariant);
    assert.strictEqual(v.ok, true);
    const nullStatus = v.files.find((f) => f.store === files.find((x) => x.bytes === null).store);
    assert.match(nullStatus.note, /size\/sha not recorded/);
    assert.notStrictEqual(nullStatus.status, 'size');
    fs.rmSync(store.storePath(root, files[0].store));
    assert.strictEqual((await h.m.installer.verify(row.id, cpuVariant)).ok, false);
  });
});

// ── S1, S2 ──

describe('S1: a request for a variant the row does not publish uses the row default', () => {
  const fp32Only = shipped.list().find((r) => r.engine === 'webgpu' && r.status === 'unproven'
    && Object.keys(r.variants).length === 1 && Object.keys(r.variants)[0] === 'fp32');
  test('there is a fp32-only shipped row', () => assert.ok(fp32Only));

  test('ensure("fp16") on it answers with its fp32 files and says which variant', async () => {
    const root = tmp();
    plant(root, fp32Only, 'fp32');
    const h = ipcFor({ root, selected: { engine: 'webgpu', modelId: fp32Only.id } });
    const r = await h.m.ensure('fp16', fp32Only.id);
    assert.strictEqual(r.success, true, r.error);
    assert.strictEqual(r.variant, 'fp32');
    assert.strictEqual(h.fetches.length + h.downloads.length, 0);
  });

  test('a nonsense variant is still refused', async () => {
    const h = ipcFor({ selected: { engine: 'webgpu', modelId: fp32Only.id } });
    assert.strictEqual((await h.m.ensure('int4', fp32Only.id)).success, false);
  });
});

describe('S2: the fp32 variant looks for its own graph name, not the fp16 one', () => {
  test('every shipped parakeet-js row: filenames.encoder is the encoder file of THAT variant', () => {
    for (const row of shipped.list().filter((r) => r.loader === 'parakeet-js' && r.status !== 'unavailable')) {
      for (const variant of Object.keys(row.variants)) {
        const files = shipped.filesFor(row.id, variant);
        const out = buildLoadSpec(row, variant, files, (f) => `http://x/${f.name}`);
        assert.strictEqual(out.ok, true);
        const enc = files.find((f) => f.key === 'encoderUrl');
        assert.strictEqual(out.spec.filenames.encoder, enc.name, `${row.id}/${variant}`);
      }
    }
  });
});

// ── S5 ──

describe('S5: nothing outside the models root can be deleted', () => {
  test('the validator rejects separators and ".." in store keys, file names and parts', () => {
    const base = JSON.parse(JSON.stringify(require('../app/stt/model-registry.json')));
    assert.strictEqual(shipped.validate(base).ok, true);
    const bad = (mutate) => {
      const doc = JSON.parse(JSON.stringify(base));
      mutate(doc.models.find((r) => r.id === unmirrored('webgpu')[0].id));
      return shipped.validate(doc);
    };
    for (const evil of ['../x', 'a/b', 'a\\b', '..']) {
      assert.strictEqual(bad((r) => { r.storeKey = evil; }).ok, false, `storeKey ${evil}`);
      assert.strictEqual(bad((r) => { Object.values(r.variants)[0].files[0].parts = [evil]; }).ok, false, `part ${evil}`);
    }
    // A file name may be a repo subfolder path, but never an escape.
    for (const evil of ['../x', 'a/../b', '/abs', 'a//b', 'a/', 'a\\b', '..', '.', 'a/./b', 'a\0b']) {
      assert.strictEqual(bad((r) => { Object.values(r.variants)[0].files[0].name = evil; }).ok, false, `name ${evil}`);
    }
  });

  test('a file in a repo subfolder is valid, stored flat for a GPU row and in a subfolder for a CPU row', () => {
    const base = clone(require('../app/stt/model-registry.json'));
    // a GPU row whose first file is at the repo root (a row that already lists subfolder files would double the prefix)
    const gpu = base.models.find((r) => r.id === unmirrored('webgpu').find((x) => !Object.values(x.variants)[0].files[0].name.includes('/')).id);
    const gf = Object.values(gpu.variants)[0].files[0];
    gf.name = `onnx/${gf.name}`;
    assert.strictEqual(shipped.validate(base).ok, true, shipped.validate(base).errors.join('; '));
    const reg = createRegistry(base);
    assert.strictEqual(reg.storePath(gpu.id, Object.keys(gpu.variants)[0], gf.name), `${gpu.storeKey}__onnx__${gf.name.slice(5)}`);
    assert.strictEqual(store.manifestFromRow(reg.get(gpu.id))[Object.keys(gpu.variants)[0]][0].name, `${gpu.storeKey}__onnx__${gf.name.slice(5)}`);
    const cpu = base.models.find((r) => r.id === unmirrored('local')[0].id);
    const cf = Object.values(cpu.variants)[0].files[0];
    const parentName = cf.name;
    cf.name = `sub/${cf.name}`;
    // a sidecar must sit beside its parent (switching-plan R1): move it into the same subfolder
    for (const f of Object.values(cpu.variants)[0].files) {
      if (f.sidecarOf === parentName) { f.sidecarOf = cf.name; f.name = `sub/${f.name}`; }
    }
    assert.strictEqual(shipped.validate(base).ok, true, shipped.validate(base).errors.join('; '));
    assert.strictEqual(store.manifestFromRow(createRegistry(base).get(cpu.id))[Object.keys(cpu.variants)[0]][0].name, `cpu/${cpu.storeKey}/${cf.name}`);
    // two names that would fold to one store name are refused
    const twin = clone(gf);
    twin.name = `onnx__${gf.name.slice(5)}`;
    Object.values(gpu.variants)[0].files.push(twin);
    assert.match(shipped.validate(base).errors.join('\n'), /would be stored as/);
  });

  test('URLs percent-encode each segment and keep subfolders; sidecar .data files get their own URL', () => {
    const src = { kind: 'huggingface', base: 'https://huggingface.co/o/r/resolve/abc' };
    assert.strictEqual(store.sourceUrls(null, { upstream: 'onnx/a b#1.onnx' }, src).url,
      'https://huggingface.co/o/r/resolve/abc/onnx/a%20b%231.onnx');
    assert.strictEqual(store.sourceUrls(null, { upstream: 'dec.onnx.data' }, src).url, 'https://huggingface.co/o/r/resolve/abc/dec.onnx.data');
    assert.strictEqual(store.sourceUrls(null, { upstream: 'x', parts: ['x.part0'] }, { kind: 'mirror', base: 'http://m' }).parts[0], 'http://m/x.part0');
    // the real GPU Fluid row: the decoder's .data sidecar is a file of its own under its own key
    // (selected by id: the row was demoted to unavailable in 3.2.3 but keeps its pinned files)
    const fluid = shipped.get('webgpu-fluid-speech-pro');
    assert.ok(fluid, 'a shipped GPU row lists a decoder .data sidecar');
    const files = store.manifestFromRow(fluid)[fluid.defaultVariant];
    const dec = files.find((f) => f.key === 'decoderUrl');
    const decData = files.find((f) => f.key === 'decoderDataUrl');
    assert.strictEqual(decData.upstream, `${dec.upstream}.data`);
    assert.strictEqual(store.sourceUrls(fluid, decData, store.sourceFor(fluid)).url,
      `https://huggingface.co/${fluid.upstream.repo}/resolve/${fluid.upstream.revision}/${decData.upstream}`);
  });

  test('a record entry or a hostile row with ".." in a file name is refused by the store', () => {
    assert.throws(() => store.storeName({ id: 'x', engine: 'local', storeKey: 'k' }, '../x'), /unsafe file name/);
    assert.throws(() => store.storeName({ id: 'x', engine: 'webgpu', storeKey: 'k' }, 'a/../b'), /unsafe file name/);
  });

  test('remove skips a record entry that points outside the root', async () => {
    const outer = tmp();
    const root = path.join(outer, 'models');
    fs.mkdirSync(root);
    const victim = path.join(outer, 'precious.txt');
    fs.writeFileSync(victim, 'keep me');
    const reg = createRegistry({ models: [{ ...unmirrored('webgpu')[0], id: 'webgpu-rm-fx', storeKey: 'rmfx', mirror: { base: 'http://m.test/x' } }] });
    const variant = Object.keys(reg.get('webgpu-rm-fx').variants)[0];
    modelInstalls.writeRecord(root, 'webgpu-rm-fx', variant, {
      version: '1', files: [{ store: '../precious.txt', bytes: 7, sha256: null }], installedAt: 'x', source: 'x',
      verifiedAt: null, adopted: false, lastUsedAt: null,
    });
    const h = ipcFor({ root, registry: reg });
    const r = await h.m.remove('webgpu-rm-fx', variant);
    assert.strictEqual(r.success, true);
    assert.strictEqual(fs.readFileSync(victim, 'utf8'), 'keep me');
    const v = await h.m.installer.verify('webgpu-rm-fx', variant);
    assert.ok(v.code === 'NOT_INSTALLED' || v.success === false || v.files.every((f) => f.status !== 'ok'));
  });

  test('verify reports an outside path as missing and never hashes it', async () => {
    const outer = tmp();
    const root = path.join(outer, 'models');
    fs.mkdirSync(root);
    fs.writeFileSync(path.join(outer, 'secret.txt'), 'x');
    const reg = createRegistry({ models: [{ ...unmirrored('webgpu')[0], id: 'webgpu-vf-fx', storeKey: 'vffx', mirror: { base: 'http://m.test/x' } }] });
    const variant = Object.keys(reg.get('webgpu-vf-fx').variants)[0];
    modelInstalls.writeRecord(root, 'webgpu-vf-fx', variant, {
      version: '1', files: [{ store: '../secret.txt', bytes: 1, sha256: 'a'.repeat(64) }], installedAt: 'x', source: 'x',
      verifiedAt: null, adopted: false, lastUsedAt: null,
    });
    let hashed = false;
    const h = ipcFor({ root, registry: reg });
    const installer = createInstaller({ root, registry: reg, installs: { get: () => modelInstalls.getRecord(root, 'webgpu-vf-fx', variant).record, set() {}, remove() {}, all: () => ({}) }, fetchImpl() {}, hashFile: async () => { hashed = true; return 'a'.repeat(64); } });
    const v = await installer.verify('webgpu-vf-fx', variant);
    assert.strictEqual(hashed, false);
    assert.strictEqual(v.ok, false);
    assert.strictEqual(v.files[0].status, 'missing');
    assert.ok(h);
  });
});

// ── S6 ──

describe('S6: ensure never fetches a model that was never installed', () => {
  const reg = createRegistry({ models: [
    { ...V2, id: 'webgpu-v2-fx', storeKey: '', legacyNames: true, mirror: { base: 'http://mirror.test/v2' } },
    { ...unmirrored('webgpu')[0], id: 'webgpu-ok-fx', storeKey: 'okfx', mirror: { base: 'http://mirror.test/ok' },
      variants: { fp16: { files: [{ name: 'a.onnx', key: 'encoderUrl', bytes: 10, sha256: null }, { name: 'b.onnx', key: 'decoderUrl', bytes: 5, sha256: null }, { name: 'v.txt', key: 'tokenizerUrl', bytes: 3, sha256: null }] } },
      defaultVariant: 'fp16' },
  ] });

  test('a mirrored non-legacy row with no record and no files: not-installed, zero requests', async () => {
    const h = ipcFor({ registry: reg, selected: { engine: 'webgpu', modelId: 'webgpu-ok-fx' } });
    const r = await h.m.ensure('fp16', 'webgpu-ok-fx');
    assert.strictEqual(r.success, false);
    assert.strictEqual(r.code, 'not-installed');
    assert.strictEqual(h.fetches.length + h.downloads.length, 0);
  });

  test('with a record and one file gone (repair), ensure goes to the row\'s mirror for just that file', async () => {
    const root = tmp();
    const h = ipcFor({ root, registry: reg, selected: { engine: 'webgpu', modelId: 'webgpu-ok-fx' } });
    assert.strictEqual((await h.m.install('webgpu-ok-fx', 'fp16', { wait: true })).success, true);
    fs.rmSync(store.storePath(root, 'okfx__b.onnx'));
    h.fetches.length = 0;
    await h.m.ensure('fp16', 'webgpu-ok-fx'); // the stub network is offline: the attempt is what counts
    assert.ok(h.fetches.length > 0);
    assert.ok(h.fetches.every((u) => u === 'http://mirror.test/ok/b.onnx'), h.fetches.join(','));
  });

  test('the legacy row still self-heals with no record (as before)', async () => {
    const h = ipcFor({ registry: reg, selected: { engine: 'webgpu', modelId: 'webgpu-v2-fx' } });
    await h.m.ensure('fp16', 'webgpu-v2-fx');
    assert.ok(h.downloads.length + h.fetches.length > 0);
  });
});
