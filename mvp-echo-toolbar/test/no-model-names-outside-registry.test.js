/**
 * A model id or a store file name is written down in ONE place: app/stt/model-registry.json.
 * This test scans app/**\/*.{js,ts,tsx} (not the registry module, not tests) for those literals.
 *
 * Code that predates the registry still contains some. Those locations are listed, by
 * file and literal, in test/fixtures/registry-literal-allowlist.json. The list only
 * shrinks: any literal in a file that is not listed fails this test. When a work package
 * removes a literal, delete its entry (STRICT_ALLOWLIST=1 reports entries that no longer match).
 *
 * Regenerate from the current tree (review the diff, it must not grow):
 *   WRITE_ALLOWLIST=1 node --test test/no-model-names-outside-registry.test.js
 */
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const DATA = require('../app/stt/model-registry.json');

const ROOT = path.join(__dirname, '..');
const APP = path.join(ROOT, 'app');
const ALLOWLIST_FILE = path.join(__dirname, 'fixtures', 'registry-literal-allowlist.json');
const EXCLUDED = new Set([path.join('app', 'stt', 'model-registry.js')]);

/** Every id and every store file name (including part names) the registry knows. */
function literals() {
  const out = new Set();
  for (const row of DATA.models) {
    out.add(row.id);
    for (const v of Object.values(row.variants)) {
      for (const f of v.files) {
        out.add(f.name);
        for (const p of f.parts || []) out.add(p);
      }
    }
  }
  return [...out].sort();
}

const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** A literal counts only as a whole name: not inside a longer name or path segment. */
const matcher = (lit) => new RegExp(`(?<![\\w.-])${escape(lit)}(?![\\w-]|\\.\\w)`);

function sourceFiles(dir, acc = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name !== 'node_modules') sourceFiles(full, acc);
    } else if (/\.(js|ts|tsx)$/.test(e.name) && !/\.d\.ts$/.test(e.name)) {
      const rel = path.relative(ROOT, full);
      if (!EXCLUDED.has(rel) && !/\.test\.[jt]sx?$/.test(e.name)) acc.push(rel);
    }
  }
  return acc;
}

/** @returns {Array<{file: string, literal: string}>} sorted, posix paths */
function findLocations() {
  const lits = literals().map((l) => [l, matcher(l)]);
  const found = [];
  for (const rel of sourceFiles(APP)) {
    const text = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    for (const [lit, re] of lits) if (re.test(text)) found.push({ file: rel.split(path.sep).join('/'), literal: lit });
  }
  return found.sort((a, b) => (a.file + a.literal).localeCompare(b.file + b.literal));
}

const key = (x) => `${x.file} :: ${x.literal}`;

if (process.env.WRITE_ALLOWLIST) {
  fs.mkdirSync(path.dirname(ALLOWLIST_FILE), { recursive: true });
  fs.writeFileSync(ALLOWLIST_FILE, JSON.stringify({
    comment: 'Existing locations of registry model ids / store file names outside the registry. Only ever remove entries.',
    allowed: findLocations(),
  }, null, 2) + '\n');
}

test('the literal set is non-empty and includes the ids and a v2 store name', () => {
  const lits = literals();
  for (const must of ['local-fast', 'webgpu-parakeet-0.6b', 'webgpu-phonon-2.5-en', 'encoder-model.fp16.onnx']) {
    assert.ok(lits.includes(must), must);
  }
});

test('no model id or store file name appears in app code outside the registry, except allowlisted locations', () => {
  const allowed = new Set(JSON.parse(fs.readFileSync(ALLOWLIST_FILE, 'utf8')).allowed.map(key));
  const offenders = findLocations().filter((x) => !allowed.has(key(x)));
  assert.deepStrictEqual(offenders.map(key), [],
    'Move these names into app/stt/model-registry.json and read them through model-registry.js. ' +
    'Do not add to the allowlist.');
});

test('the scanner flags a literal in a new file (it is not vacuous)', () => {
  const probe = path.join(APP, 'stt', '__registry_probe__.js');
  fs.writeFileSync(probe, "module.exports = 'local-fast';\n");
  try {
    const hits = findLocations().filter((x) => x.file === 'app/stt/__registry_probe__.js');
    assert.deepStrictEqual(hits.map((h) => h.literal), ['local-fast']);
  } finally { fs.rmSync(probe, { force: true }); }
});

test('the matcher takes whole names only', () => {
  assert.ok(matcher('local-fast').test("x = 'local-fast';"));
  assert.ok(!matcher('local-fast').test('local-fast-x'));
  assert.ok(!matcher('encoder-model.onnx').test('encoder-model.onnx.data'));
  assert.ok(matcher('encoder-model.onnx').test('see encoder-model.onnx.'));
  assert.ok(!matcher('vocab.txt').test('my-vocab.txt'));
});

test('allowlist entries all still match something (STRICT_ALLOWLIST=1 to enforce; otherwise informational)', () => {
  const now = new Set(findLocations().map(key));
  const stale = JSON.parse(fs.readFileSync(ALLOWLIST_FILE, 'utf8')).allowed.map(key).filter((k) => !now.has(k));
  if (process.env.STRICT_ALLOWLIST) assert.deepStrictEqual(stale, []);
  else if (stale.length) console.log(`# allowlist entries to delete: ${stale.length}`);
});
