/** scripts/gen-notice.mjs: NOTICE from registry licences; fails on a row without one. */
import { test, describe } from 'node:test';
import assert from 'node:assert';
import { createRequire } from 'node:module';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const require = createRequire(import.meta.url);
const reg = require('../app/stt/model-registry.json');
const G = await import('../scripts/gen-notice.mjs');

const lic = { spdx: 'MIT', attribution: 'by someone', url: 'https://x.test', notice: 'n' };

describe('buildNotice', () => {
  test('shipped registry produces a NOTICE naming every row, its spdx and url', () => {
    const { text, errors } = G.buildNotice(reg.models);
    assert.deepStrictEqual(errors, []);
    for (const row of reg.models) {
      assert.ok(text.includes(row.id), `${row.id} listed`);
      assert.ok(text.includes(row.licence.spdx));
      assert.ok(text.includes(row.licence.url));
      assert.ok(text.includes(row.licence.attribution));
    }
  });
  test('is deterministic and sorted by id', () => {
    const a = G.buildNotice([{ id: 'b', licence: lic }, { id: 'a', licence: lic }]).text;
    const b = G.buildNotice([{ id: 'a', licence: lic }, { id: 'b', licence: lic }]).text;
    assert.strictEqual(a, b);
    assert.ok(a.indexOf('(a)') < a.indexOf('(b)'));
  });
  test('a row without a licence, an empty field, or a TODO placeholder fails and yields no text', () => {
    for (const bad of [undefined, null, { ...lic, notice: '' }, { ...lic, url: undefined }, { ...lic, attribution: 'TODO' }]) {
      const r = G.buildNotice([{ id: 'ok', licence: lic }, { id: 'broken', licence: bad }]);
      assert.strictEqual(r.text, null);
      assert.ok(r.errors.every((e) => e.startsWith('broken')), JSON.stringify(r.errors));
      assert.ok(r.errors.length >= 1);
    }
  });
});

describe('main', () => {
  const run = (argv) => { const s = { out: '', err: '' }; const code = G.main(argv, { out: (x) => { s.out += x; }, err: (x) => { s.err += x; } }); return { code, ...s }; };
  test('stdout by default, exit 0, for the shipped registry', () => {
    const r = run([]);
    assert.strictEqual(r.code, 0);
    assert.match(r.out, /^MODEL LICENCES/);
  });
  test('--out writes the file instead of stdout', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gn-'));
    try {
      const r = run(['--out', join(dir, 'N.txt')]);
      assert.strictEqual(r.code, 0);
      assert.strictEqual(r.out, '');
      assert.match(readFileSync(join(dir, 'N.txt'), 'utf8'), /MODEL LICENCES/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  test('a registry with a licence-less row exits non-zero and writes no file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gn-'));
    try {
      const bad = join(dir, 'reg.json');
      writeFileSync(bad, JSON.stringify({ models: [...reg.models.slice(0, 1), { id: 'no-lic' }] }));
      const out = join(dir, 'N.txt');
      const r = run(['--registry', bad, '--out', out]);
      assert.notStrictEqual(r.code, 0);
      assert.match(r.err, /no-lic/);
      assert.throws(() => readFileSync(out));
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  test('unreadable registry and unknown args are non-zero', () => {
    assert.strictEqual(run(['--registry', '/nonexistent/x.json']).code, 1);
    assert.strictEqual(run(['--wat']).code, 2);
  });
});
