/** EN-03 / MP-20 — the one helper every config write goes through. */
const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { writeJsonAtomic, readJsonWithBackup } = require('../app/stt/atomic-json');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mvp-atomic-'));
let n = 0;
const fresh = () => path.join(dir, `c${n++}.json`);
const json = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));

/** Run `fn` with one fs function replaced. */
function faulty(name, impl, fn) {
  const original = fs[name];
  fs[name] = impl(original);
  try { return fn(); } finally { fs[name] = original; }
}
const failWith = (code) => () => () => { throw Object.assign(new Error(code), { code }); };

describe('writeJsonAtomic', () => {
  test('a failure before the rename leaves the old content in place', () => {
    const f = fresh();
    writeJsonAtomic(f, { v: 1 });
    faulty('fsyncSync', failWith('ENOSPC'), () => assert.throws(() => writeJsonAtomic(f, { v: 2 }), /ENOSPC/));
    assert.deepStrictEqual(json(f), { v: 1 });
  });

  test('the previous good content is kept as .bak, and a torn file never replaces it', () => {
    const f = fresh();
    writeJsonAtomic(f, { v: 1 });
    writeJsonAtomic(f, { v: 2 });
    assert.deepStrictEqual(json(`${f}.bak`), { v: 1 });
    fs.writeFileSync(f, '{"v":');
    writeJsonAtomic(f, { v: 3 });
    assert.deepStrictEqual(json(f), { v: 3 });
    assert.deepStrictEqual(json(`${f}.bak`), { v: 1 });
  });

  test('a briefly locked target (Windows scanner) is retried', () => {
    const f = fresh();
    let left = 2;
    faulty('renameSync', (real) => (from, to) => {
      if (to === f && left-- > 0) throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
      return real(from, to);
    }, () => writeJsonAtomic(f, { v: 1 }));
    assert.deepStrictEqual(json(f), { v: 1 });
  });

  test('a target locked for longer is still written, with no temp file left', () => {
    const f = fresh();
    writeJsonAtomic(f, { v: 1 });
    faulty('renameSync', (real) => (from, to) => {
      if (to === f) throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
      return real(from, to);
    }, () => writeJsonAtomic(f, { v: 2 }));
    assert.deepStrictEqual(json(f), { v: 2 });
    assert.strictEqual(fs.existsSync(`${f}.tmp`), false);
  });
});

describe('readJsonWithBackup', () => {
  test('missing, file, backup and corrupt are four different answers', () => {
    const f = fresh();
    assert.strictEqual(readJsonWithBackup(f).source, 'missing');
    fs.writeFileSync(f, '');
    assert.deepStrictEqual(readJsonWithBackup(f), { value: null, source: 'corrupt' });
    fs.writeFileSync(`${f}.bak`, '{"v":1}');
    assert.deepStrictEqual(readJsonWithBackup(f), { value: { v: 1 }, source: 'backup' });
    fs.writeFileSync(f, '{"v":2}');
    assert.deepStrictEqual(readJsonWithBackup(f), { value: { v: 2 }, source: 'file' });
  });

  test('a half-written temp file is ignored', () => {
    const f = fresh();
    writeJsonAtomic(f, { v: 1 });
    fs.writeFileSync(`${f}.tmp`, '{"v":9');
    assert.deepStrictEqual(readJsonWithBackup(f), { value: { v: 1 }, source: 'file' });
  });
});

describe('an unreadable file is unknown', () => {
  const locked = (target, fn) => faulty('readFileSync', (real) => (p, ...rest) => {
    if (p === target) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
    return real(p, ...rest);
  }, fn);

  test('it is neither corrupt nor missing, with or without a backup', () => {
    const f = fresh();
    writeJsonAtomic(f, { v: 1 });
    locked(f, () => assert.deepStrictEqual(readJsonWithBackup(f), { value: null, source: 'unreadable' }));
    writeJsonAtomic(f, { v: 2 });
    locked(f, () => assert.deepStrictEqual(readJsonWithBackup(f), { value: { v: 1 }, source: 'unreadable' }));
  });

  test('it is never overwritten, and neither is its backup', () => {
    const f = fresh();
    writeJsonAtomic(f, { v: 1 });
    writeJsonAtomic(f, { v: 2 });
    locked(f, () => assert.throws(() => writeJsonAtomic(f, { v: 3 }), { code: 'EACCES' }));
    assert.deepStrictEqual(json(f), { v: 2 });
    assert.deepStrictEqual(json(`${f}.bak`), { v: 1 });
  });

  test('a damaged file whose backup is locked is unknown too, and is left alone', () => {
    const f = fresh();
    fs.writeFileSync(f, '{"torn');
    fs.writeFileSync(`${f}.bak`, '{"v":1}');
    locked(`${f}.bak`, () => {
      assert.strictEqual(readJsonWithBackup(f).source, 'unreadable');
      assert.throws(() => writeJsonAtomic(f, { v: 3 }), { code: 'EACCES' });
    });
    assert.strictEqual(fs.readFileSync(f, 'utf8'), '{"torn');
  });
});
