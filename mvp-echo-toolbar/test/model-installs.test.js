/** WP1 — install records, the launch check, and zero-fetch adoption of the v2 files. */
const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const installs = require('../app/main/model-installs');
const reg = require('../app/stt/model-registry');

let root;
let realFetch;
let fetchCalls;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'mvp-installs-'));
  realFetch = global.fetch;
  fetchCalls = [];
  global.fetch = (...a) => { fetchCalls.push(a); throw new Error('fetch must not be called'); };
});
afterEach(() => {
  global.fetch = realFetch;
  fs.rmSync(root, { recursive: true, force: true });
});

/** The shipped registry with every byte count shrunk to a few bytes, so fixtures stay tiny. */
function tinyRegistry() {
  const doc = JSON.parse(JSON.stringify(require('../app/stt/model-registry.json')));
  for (const r of doc.models) for (const v of Object.values(r.variants)) {
    for (const f of v.files) if (f.bytes !== null) f.bytes = (f.bytes % 89) + 3;
  }
  return reg.createRegistry(doc);
}
function lay(registry, id, variant, { skip, wrong } = {}) {
  for (const f of registry.filesFor(id, variant)) {
    if (f.name === skip) continue;
    const full = path.join(root, f.store);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, Buffer.alloc(f.name === wrong ? f.bytes + 1 : f.bytes, 1));
  }
}
const json = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));
const FIXED = () => '2026-12-15T00:00:00.000Z';

describe('records', () => {
  test('an empty root reads as no records, and a record round-trips', () => {
    const r = installs.readInstalls(root);
    assert.deepStrictEqual([r.success, r.records, r.source], [true, {}, 'missing']);
    const rec = { version: 'v', files: [{ store: 'a', bytes: 1, sha256: null }], adopted: false, lastUsedAt: null };
    assert.deepStrictEqual(installs.writeRecord(root, 'webgpu-x', 'fp16', rec), { success: true });
    assert.deepStrictEqual(installs.getRecord(root, 'webgpu-x', 'fp16'), { success: true, record: rec });
    assert.strictEqual(json(installs.installsPath(root)).schema, 1);
    assert.strictEqual(installs.getRecord(root, 'webgpu-x', 'fp32').record, null);
  });

  test('a second write keeps the first as installed.json.bak', () => {
    installs.writeRecord(root, 'a', 'v', { n: 1 });
    installs.writeRecord(root, 'b', 'v', { n: 2 });
    assert.deepStrictEqual(Object.keys(json(installs.installsPath(root)).records).sort(), ['a/v', 'b/v']);
    assert.deepStrictEqual(Object.keys(json(`${installs.installsPath(root)}.bak`).records), ['a/v']);
  });

  test('removeRecord removes only the record, never a model file', () => {
    fs.writeFileSync(path.join(root, 'keep.bin'), 'x');
    installs.writeRecord(root, 'a', 'v', { n: 1 });
    installs.writeRecord(root, 'b', 'v', { n: 2 });
    assert.deepStrictEqual(installs.removeRecord(root, 'a', 'v'), { success: true, removed: true });
    assert.deepStrictEqual(installs.removeRecord(root, 'a', 'v'), { success: true, removed: false });
    assert.strictEqual(installs.getRecord(root, 'a', 'v').record, null);
    assert.ok(installs.getRecord(root, 'b', 'v').record);
    assert.ok(fs.existsSync(path.join(root, 'keep.bin')));
  });

  test('touchLastUsed sets lastUsedAt on an existing record and creates nothing', () => {
    installs.writeRecord(root, 'a', 'v', { n: 1, lastUsedAt: null });
    assert.deepStrictEqual(installs.touchLastUsed(root, 'a', 'v', FIXED), { success: true, touched: true });
    assert.strictEqual(installs.getRecord(root, 'a', 'v').record.lastUsedAt, FIXED());
    assert.strictEqual(installs.getRecord(root, 'a', 'v').record.n, 1);
    assert.deepStrictEqual(installs.touchLastUsed(root, 'zzz', 'v', FIXED), { success: true, touched: false });
    assert.strictEqual(installs.getRecord(root, 'zzz', 'v').record, null);
  });

  test('a torn installed.json falls back to the backup', () => {
    installs.writeRecord(root, 'a', 'v', { n: 1 });
    installs.writeRecord(root, 'b', 'v', { n: 2 });
    fs.writeFileSync(installs.installsPath(root), '{"records":');
    const r = installs.readInstalls(root);
    assert.strictEqual(r.source, 'backup');
    assert.deepStrictEqual(Object.keys(r.records), ['a/v']);
  });

  test('a failed write returns structured failure and leaves the old file', () => {
    installs.writeRecord(root, 'a', 'v', { n: 1 });
    const orig = fs.fsyncSync;
    fs.fsyncSync = () => { throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' }); };
    let res;
    try { res = installs.writeRecord(root, 'b', 'v', { n: 2 }); } finally { fs.fsyncSync = orig; }
    assert.strictEqual(res.success, false);
    assert.match(res.error, /ENOSPC/);
    assert.deepStrictEqual(Object.keys(json(installs.installsPath(root)).records), ['a/v']);
  });
});

describe('launchCheck', () => {
  const record = (files) => ({ files });
  test('passes when every file exists at its recorded size', () => {
    fs.writeFileSync(path.join(root, 'a'), '123');
    fs.mkdirSync(path.join(root, 'cpu', 'k'), { recursive: true });
    fs.writeFileSync(path.join(root, 'cpu', 'k', 'b'), '12');
    const res = installs.launchCheck(record([{ store: 'a', bytes: 3 }, { store: path.join('cpu', 'k', 'b'), bytes: 2 }]), root);
    assert.deepStrictEqual(res, { ok: true, missing: [], wrongSize: [] });
  });
  test('a missing file fails and is named', () => {
    fs.writeFileSync(path.join(root, 'a'), '123');
    const res = installs.launchCheck(record([{ store: 'a', bytes: 3 }, { store: 'gone', bytes: 1 }]), root);
    assert.deepStrictEqual([res.ok, res.code, res.missing, res.wrongSize], [false, 'damaged', ['gone'], []]);
  });
  test('a wrong-size file fails and is named', () => {
    fs.writeFileSync(path.join(root, 'a'), '1234');
    const res = installs.launchCheck(record([{ store: 'a', bytes: 3 }]), root);
    assert.deepStrictEqual([res.ok, res.code, res.missing, res.wrongSize], [false, 'damaged', [], ['a']]);
  });
  test('no record, or a record with no files, is not-installed', () => {
    assert.strictEqual(installs.launchCheck(null, root).code, 'not-installed');
    assert.strictEqual(installs.launchCheck({ files: [] }, root).code, 'not-installed');
  });
  test('a store path that escapes the root is refused, not followed', () => {
    fs.writeFileSync(path.join(path.dirname(root), 'outside-probe'), 'x');
    try {
      const res = installs.launchCheck(record([{ store: path.join('..', 'outside-probe'), bytes: 1 }]), root);
      assert.strictEqual(res.ok, false);
    } finally { fs.rmSync(path.join(path.dirname(root), 'outside-probe'), { force: true }); }
  });
  test('it touches no network and does not read file contents', () => {
    fs.writeFileSync(path.join(root, 'a'), '123');
    const origRead = fs.readFileSync;
    fs.readFileSync = () => { throw new Error('launchCheck must only stat'); };
    try { assert.strictEqual(installs.launchCheck(record([{ store: 'a', bytes: 3 }]), root).ok, true); }
    finally { fs.readFileSync = origRead; }
    assert.strictEqual(fetchCalls.length, 0);
  });
});

describe('adoptLegacy', () => {
  test('adopts every v2 variant whose files pass the size check, with zero fetches', () => {
    const r = tinyRegistry();
    lay(r, 'webgpu-parakeet-0.6b', 'fp16');
    lay(r, 'webgpu-parakeet-0.6b', 'int8');
    const res = installs.adoptLegacy(root, r, FIXED);
    assert.strictEqual(res.success, true);
    assert.deepStrictEqual(res.adopted.sort(), ['webgpu-parakeet-0.6b/fp16', 'webgpu-parakeet-0.6b/int8']);
    assert.deepStrictEqual(res.skipped.map((s) => s.key), ['webgpu-parakeet-0.6b/fp32']);
    assert.strictEqual(fetchCalls.length, 0);
    const rec = installs.getRecord(root, 'webgpu-parakeet-0.6b', 'fp16').record;
    assert.strictEqual(rec.adopted, true);
    assert.strictEqual(rec.source, 'adopted');
    assert.strictEqual(rec.installedAt, FIXED());
    assert.deepStrictEqual(rec.files.map((f) => f.store), r.filesFor('webgpu-parakeet-0.6b', 'fp16').map((f) => f.store));
    // The adopted record passes the very check a launch runs.
    assert.strictEqual(installs.launchCheck(rec, root).ok, true);
  });

  test('model files are not moved, rewritten or deleted', () => {
    const r = tinyRegistry();
    lay(r, 'webgpu-parakeet-0.6b', 'fp16');
    const snap = () => fs.readdirSync(root).filter((n) => n !== 'installed.json' && !n.startsWith('installed.json.'))
      .map((n) => [n, fs.statSync(path.join(root, n)).mtimeMs, fs.statSync(path.join(root, n)).size]);
    const before = snap();
    installs.adoptLegacy(root, r, FIXED);
    assert.deepStrictEqual(snap(), before);
  });

  test('a missing or wrong-size file means no record for that variant, and nothing is deleted', () => {
    const r = tinyRegistry();
    lay(r, 'webgpu-parakeet-0.6b', 'int8', { skip: 'encoder-model.int8.onnx' });
    lay(r, 'webgpu-parakeet-0.6b', 'fp16', { wrong: 'vocab.txt' }); // vocab.txt is shared, so it is wrong for int8 too
    const res = installs.adoptLegacy(root, r, FIXED);
    assert.deepStrictEqual(res.adopted, []);
    assert.strictEqual(installs.getRecord(root, 'webgpu-parakeet-0.6b', 'fp16').record, null);
    assert.ok(fs.existsSync(path.join(root, 'vocab.txt')), 'the odd file is left for the normal self-heal');
    assert.strictEqual(fetchCalls.length, 0);
  });

  test('it never adopts the bundled CPU model or a new-model row', () => {
    const r = tinyRegistry();
    lay(r, 'webgpu-phonon-2.5-en', 'fp16');
    assert.deepStrictEqual(installs.adoptLegacy(root, r, FIXED).adopted, []);
    assert.strictEqual(installs.getRecord(root, 'local-fast', 'int8').record, null);
  });

  test('an existing record is left alone, and a rerun is a no-op', () => {
    const r = tinyRegistry();
    lay(r, 'webgpu-parakeet-0.6b', 'fp16');
    installs.writeRecord(root, 'webgpu-parakeet-0.6b', 'fp16', { custom: true, files: [] });
    assert.deepStrictEqual(installs.adoptLegacy(root, r, FIXED).adopted, []);
    assert.deepStrictEqual(installs.getRecord(root, 'webgpu-parakeet-0.6b', 'fp16').record, { custom: true, files: [] });
    installs.removeRecord(root, 'webgpu-parakeet-0.6b', 'fp16');
    assert.strictEqual(installs.adoptLegacy(root, r, FIXED).adopted.length, 1);
    assert.deepStrictEqual(installs.adoptLegacy(root, r, FIXED).adopted, []);
  });

  test('it refuses to write over an installed.json it cannot read', () => {
    const r = tinyRegistry();
    lay(r, 'webgpu-parakeet-0.6b', 'fp16');
    installs.writeRecord(root, 'other', 'v', { n: 1 });
    const orig = fs.readFileSync;
    fs.readFileSync = (p, ...a) => {
      if (String(p).includes('installed.json')) throw Object.assign(new Error('locked'), { code: 'EPERM' });
      return orig(p, ...a);
    };
    let res;
    try { res = installs.adoptLegacy(root, r, FIXED); } finally { fs.readFileSync = orig; }
    assert.strictEqual(res.success, false);
    assert.deepStrictEqual(Object.keys(json(installs.installsPath(root)).records), ['other/v']);
  });

  test('the shipped registry, given an empty models dir, adopts nothing and fetches nothing', () => {
    assert.deepStrictEqual(installs.adoptLegacy(root, reg, FIXED).adopted, []);
    assert.strictEqual(fetchCalls.length, 0);
    assert.ok(!fs.existsSync(installs.installsPath(root)), 'no empty installed.json is written');
  });
});
