/**
 * Installing a model that is published as one .tar.bz2: download, sha256, extract
 * only the listed files, prove each one, then move into place. The real downloader
 * runs against a fake fetch; most tests use a fake extractor, and the "real" ones
 * extract a tiny generated tar.bz2 with the system tar.
 *
 * Fixture rows only: no real model id or store file name appears here.
 */

const { test, describe } = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const { createInstaller, CODES } = require('../app/main/model-installer');
const { extractWithTar, defaultTarBin, sweepTemp, memberOf, TMP_PREFIX } = require('../app/main/model-archive');
const { archiveFromRow, sourceFor } = require('../app/main/model-store');
const reg = require('../app/stt/model-registry');

const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const mk = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const URL_ = 'http://arc.test/fx-pack.tar.bz2';
const TOP = 'fx-pack';

const BODIES = {
  'big.bin': Buffer.alloc(3000, 7),
  'mid.bin': Buffer.alloc(500, 8),
  'tok.txt': Buffer.from('a 0\nb 1\n'),
};
const EXTRA = Buffer.from('not listed: must never be extracted');

const hasTar = spawnSync('tar', ['--version']).status === 0 && spawnSync('bzip2', ['--help']).status === 0;

/** Build a real tar.bz2 with `<TOP>/{big.bin,mid.bin,tok.txt,extra.txt}` and return its bytes. */
function buildArchive(mutate = () => {}) {
  const src = mk('mvp-arc-src-');
  fs.mkdirSync(path.join(src, TOP));
  for (const [n, b] of Object.entries(BODIES)) fs.writeFileSync(path.join(src, TOP, n), b);
  fs.writeFileSync(path.join(src, TOP, 'extra.txt'), EXTRA);
  mutate(path.join(src, TOP));
  const out = path.join(mk('mvp-arc-out-'), 'a.tar.bz2');
  const r = spawnSync('tar', ['-cjf', out, '-C', src, TOP]);
  assert.strictEqual(r.status, 0, String(r.stderr));
  const bytes = fs.readFileSync(out);
  fs.rmSync(src, { recursive: true, force: true });
  fs.rmSync(path.dirname(out), { recursive: true, force: true });
  return bytes;
}

function archiveRow(archiveBytes, over = {}) {
  return {
    id: 'local-fx-arc', engine: 'local', loader: 'fx', status: 'ready', storeKey: 'fxarc', version: '1',
    variants: {
      int8: {
        archive: {
          url: URL_, bytes: archiveBytes.length, sha256: sha(archiveBytes), format: 'tar.bz2', strip: 1, root: TOP,
          files: ['big.bin', 'mid.bin', 'tok.txt'],
        },
        files: [
          { name: 'big.bin', arg: '--encoder', bytes: BODIES['big.bin'].length, sha256: sha(BODIES['big.bin']) },
          { name: 'mid.bin', arg: '--decoder', bytes: BODIES['mid.bin'].length, sha256: sha(BODIES['mid.bin']) },
          { name: 'tok.txt', arg: '--tokens', bytes: BODIES['tok.txt'].length, sha256: sha(BODIES['tok.txt']) },
        ],
      },
    },
    ...over,
  };
}

function fakeInstalls() {
  const recs = {};
  return {
    recs, get: (k) => recs[k] || null, set: (k, v) => { recs[k] = v; }, remove: (k) => { delete recs[k]; }, all: () => ({ ...recs }),
  };
}

/** A fake release host that serves `body` at URL_ (HEAD + GET), with optional fault injection. */
function fakeHost(body, { behaviour = () => null } = {}) {
  const gets = [];
  const fetchImpl = async (url, init = {}) => {
    if (init.method === 'HEAD') return { ok: true, status: 200, headers: new Map([['content-length', String(body.length)]]) };
    gets.push(url);
    const injected = await behaviour(url, init, gets.length);
    if (injected) return injected;
    return { ok: true, status: 200, arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength) };
  };
  return { fetchImpl, gets };
}

function setup(archiveBytes, { row = archiveRow(archiveBytes), host = fakeHost(archiveBytes), ...over } = {}) {
  const root = mk('mvp-arc-root-');
  const installs = fakeInstalls();
  const events = [];
  const installer = createInstaller({
    root, installs, registry: { get: (id) => (id === row.id ? row : null) }, fetchImpl: host.fetchImpl,
    statfs: () => ({ bsize: 1, bavail: 10 * 1024 ** 3 }), sleep: async () => {}, retryDelayMs: 0,
    onProgress: (e) => events.push(e), ...over,
  });
  return { root, installs, installer, host, row, events };
}

// Windows lists nested entries with backslashes; compare in one OS-neutral form.
const rootEntries = (root) => fs.readdirSync(root, { recursive: true }).map((e) => String(e).split(path.sep).join('/')).sort();
const read = (root, rel) => fs.readFileSync(path.join(root, ...rel.split('/')));

/** A fake extractor: writes `entries` ({name: Buffer|fn(destPath)}) into dest and records its call. */
function fakeExtract(entries, calls = []) {
  const fn = async (args) => {
    calls.push(args);
    if (typeof entries === 'function') return entries(args);
    for (const [name, body] of Object.entries(entries)) fs.writeFileSync(path.join(args.dest, name), body);
    return undefined;
  };
  fn.calls = calls;
  return fn;
}

const goodEntries = () => ({ ...BODIES });

describe('archive install with a fake extractor', () => {
  const ARC = Buffer.from('pretend this is a tar.bz2');

  test('downloads once, extracts only the listed members, records per-file sizes, leaves no temp folder', async () => {
    const extract = fakeExtract(goodEntries());
    const { root, installs, installer, host } = setup(ARC, { extract });
    const res = await installer.install('local-fx-arc', 'int8');

    assert.strictEqual(res.success, true, JSON.stringify(res));
    assert.strictEqual(res.state, 'installed');
    assert.deepStrictEqual(rootEntries(root), ['cpu', 'cpu/fxarc', 'cpu/fxarc/big.bin', 'cpu/fxarc/mid.bin', 'cpu/fxarc/tok.txt']);
    assert.deepStrictEqual(read(root, 'cpu/fxarc/big.bin'), BODIES['big.bin']);

    // The extractor was asked for exactly the listed names under the archive's top folder, with strip 1.
    assert.strictEqual(extract.calls.length, 1);
    assert.deepStrictEqual(extract.calls[0].members, [`${TOP}/big.bin`, `${TOP}/mid.bin`, `${TOP}/tok.txt`]);
    assert.strictEqual(extract.calls[0].strip, 1);

    // The install record is the one launchCheck / adoption already understand: per-file store, bytes, sha256.
    const rec = installs.recs['local-fx-arc/int8'];
    assert.deepStrictEqual(rec.files.map((f) => [f.store, f.bytes, f.sha256]), [
      ['cpu/fxarc/big.bin', 3000, sha(BODIES['big.bin'])],
      ['cpu/fxarc/mid.bin', 500, sha(BODIES['mid.bin'])],
      ['cpu/fxarc/tok.txt', BODIES['tok.txt'].length, sha(BODIES['tok.txt'])],
    ]);
    assert.match(rec.source, /^archive:http:\/\/arc\.test\/fx-pack\.tar\.bz2$/);
    assert.ok(rec.verifiedAt, 'archive and every file were hash-checked');
    assert.strictEqual(host.gets.length, 1);
  });

  test('a second install with every file present fetches nothing', async () => {
    const extract = fakeExtract(goodEntries());
    const { installer, host } = setup(ARC, { extract });
    await installer.install('local-fx-arc', 'int8');
    const again = await installer.install('local-fx-arc', 'int8');
    assert.strictEqual(again.success, true);
    assert.strictEqual(host.gets.length, 1);
    assert.strictEqual(extract.calls.length, 1);
  });

  test('a damaged file is repaired from the archive; the others are replaced by identical ones', async () => {
    const extract = fakeExtract(goodEntries());
    const { root, installer } = setup(ARC, { extract });
    await installer.install('local-fx-arc', 'int8');
    fs.writeFileSync(path.join(root, 'cpu/fxarc/mid.bin'), 'short');
    const res = await installer.install('local-fx-arc', 'int8');
    assert.strictEqual(res.success, true);
    assert.deepStrictEqual(read(root, 'cpu/fxarc/mid.bin'), BODIES['mid.bin']);
  });

  test('progress is reported against the archive and ends at 100', async () => {
    const { installer, events } = setup(ARC, { extract: fakeExtract(goodEntries()) });
    await installer.install('local-fx-arc', 'int8');
    assert.ok(events.length >= 1);
    assert.strictEqual(events[events.length - 1].pct, 100);
    assert.ok(events.every((e) => e.total === ARC.length));
  });

  test('the archive failing its sha256 is SHA_MISMATCH and nothing is left behind', async () => {
    const wrong = Buffer.from('a different archive of the same size!');
    const { root, installer } = setup(ARC, { host: fakeHost(Buffer.concat([wrong, Buffer.alloc(Math.max(0, ARC.length - wrong.length))]).subarray(0, ARC.length)), extract: fakeExtract(goodEntries()) });
    const res = await installer.install('local-fx-arc', 'int8');
    assert.strictEqual(res.success, false);
    assert.strictEqual(res.code, CODES.SHA_MISMATCH);
    assert.deepStrictEqual(rootEntries(root), []);
  });

  test('an extractor failure is EXTRACT_FAILED: no files moved, no record, no temp folder', async () => {
    const extract = fakeExtract(async () => { throw Object.assign(new Error('tar exited with code 2: unexpected EOF'), { code: 'EXTRACT_FAILED' }); });
    const { root, installs, installer, host } = setup(ARC, { extract });
    const res = await installer.install('local-fx-arc', 'int8');
    assert.strictEqual(res.success, false);
    assert.strictEqual(res.code, CODES.EXTRACT_FAILED);
    assert.match(res.error, /unexpected EOF/);
    assert.deepStrictEqual(rootEntries(root), []);
    assert.deepStrictEqual(installs.recs, {});
    assert.strictEqual(host.gets.length, 1, 'a bad archive is not retried');
  });

  test('a failure never deletes a working model (Re-download with a broken extractor)', async () => {
    const { root, installs, installer } = setup(ARC, { extract: fakeExtract(goodEntries()) });
    await installer.install('local-fx-arc', 'int8');
    const before = rootEntries(root).map((n) => [n, fs.statSync(path.join(root, n)).isFile() ? sha(fs.readFileSync(path.join(root, n))) : 'dir']);
    const recBefore = JSON.stringify(installs.recs);

    const failing = setup(ARC, { extract: fakeExtract(async () => { throw new Error('boom'); }) });
    // Same models root and records, a broken extractor.
    const second = createInstaller({
      root, installs, registry: { get: () => failing.row }, fetchImpl: failing.host.fetchImpl,
      statfs: () => ({ bsize: 1, bavail: 10 * 1024 ** 3 }), sleep: async () => {}, retryDelayMs: 0,
      extract: fakeExtract(async () => { throw Object.assign(new Error('boom'), { code: 'EXTRACT_FAILED' }); }),
    });
    const res = await second.install('local-fx-arc', 'int8', { force: true });
    assert.strictEqual(res.success, false);
    assert.strictEqual(res.state, 'failed');
    const after = rootEntries(root).map((n) => [n, fs.statSync(path.join(root, n)).isFile() ? sha(fs.readFileSync(path.join(root, n))) : 'dir']);
    assert.deepStrictEqual(after, before);
    assert.strictEqual(JSON.stringify(installs.recs), recBefore);
  });

  test('an archive that lacks a listed file moves nothing', async () => {
    const { root, installer } = setup(ARC, { extract: fakeExtract({ 'big.bin': BODIES['big.bin'], 'tok.txt': BODIES['tok.txt'] }) });
    const res = await installer.install('local-fx-arc', 'int8');
    assert.strictEqual(res.success, false);
    assert.strictEqual(res.code, CODES.EXTRACT_FAILED);
    assert.match(res.error, /no mid\.bin/);
    assert.deepStrictEqual(rootEntries(root), []);
  });

  test('a file of the wrong size or the wrong sha256 moves nothing', async () => {
    const wrongSize = setup(ARC, { extract: fakeExtract({ ...BODIES, 'mid.bin': Buffer.alloc(499, 8) }) });
    const a = await wrongSize.installer.install('local-fx-arc', 'int8');
    assert.strictEqual(a.code, CODES.EXTRACT_FAILED);
    assert.match(a.error, /is 499 bytes, expected 500/);
    assert.deepStrictEqual(rootEntries(wrongSize.root), []);

    const wrongHash = setup(ARC, { extract: fakeExtract({ ...BODIES, 'mid.bin': Buffer.alloc(500, 9) }) });
    const b = await wrongHash.installer.install('local-fx-arc', 'int8');
    assert.strictEqual(b.code, CODES.SHA_MISMATCH);
    assert.deepStrictEqual(rootEntries(wrongHash.root), []);
  });

  test('a link in place of a file is refused', async () => {
    const target = path.join(mk('mvp-arc-tgt-'), 'target');
    fs.writeFileSync(target, BODIES['mid.bin']);
    const { root, installer } = setup(ARC, {
      extract: fakeExtract((args) => {
        for (const n of ['big.bin', 'tok.txt']) fs.writeFileSync(path.join(args.dest, n), BODIES[n]);
        fs.symlinkSync(target, path.join(args.dest, 'mid.bin'));
      }),
    });
    const res = await installer.install('local-fx-arc', 'int8');
    assert.strictEqual(res.success, false);
    assert.match(res.error, /not a plain file/);
    assert.deepStrictEqual(rootEntries(root), []);
  });

  test('cancelling during extraction removes the temp folder and reports cancelled', async () => {
    let started;
    const startedP = new Promise((r) => { started = r; });
    const extract = async ({ signal }) => {
      started();
      await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    };
    const { root, installer } = setup(ARC, { extract });
    const p = installer.install('local-fx-arc', 'int8');
    await startedP;
    installer.cancel('local-fx-arc', 'int8');
    const res = await p;
    assert.strictEqual(res.success, false);
    assert.strictEqual(res.state, 'cancelled');
    assert.deepStrictEqual(rootEntries(root), []);
  });

  test('one automatic retry on a transport error, then success', async () => {
    const host = fakeHost(ARC, { behaviour: (url, init, n) => (n === 1 ? { ok: false, status: 503, headers: new Map() } : null) });
    const { installer } = setup(ARC, { host, extract: fakeExtract(goodEntries()) });
    const res = await installer.install('local-fx-arc', 'int8');
    assert.strictEqual(res.success, true, JSON.stringify(res));
    assert.ok(host.gets.length >= 2);
  });

  test('preflight counts the archive as well as the files', async () => {
    const big = Buffer.alloc(1000);
    const row = archiveRow(big);
    row.variants.int8.archive.bytes = 5 * 1024 ** 3;
    const { installer } = setup(big, { row, statfs: () => ({ bsize: 1, bavail: 4 * 1024 ** 3 }), extract: fakeExtract(goodEntries()) });
    const res = await installer.install('local-fx-arc', 'int8');
    assert.strictEqual(res.success, false);
    assert.strictEqual(res.code, CODES.DISK_SPACE);
  });

  test('the source of an archive row is the archive, whatever mirror is set', () => {
    const row = archiveRow(ARC, { mirror: { base: 'http://other.test' }, upstream: { repo: 'x/y', revision: 'abc' } });
    const s = sourceFor(row);
    assert.strictEqual(s.kind, 'archive');
    assert.strictEqual(s.base, URL_);
    assert.strictEqual(archiveFromRow(row, 'nope'), null);
    assert.strictEqual(archiveFromRow({ variants: { v: { files: [] } } }, 'v'), null);
  });
});

describe('the files move into place all together or not at all', () => {
  const ARC = Buffer.from('pretend this is a tar.bz2');
  const NAMES = Object.keys(BODIES);
  const OLD = (n) => Buffer.from(`old ${n}`);
  const putOld = (root) => {
    fs.mkdirSync(path.join(root, 'cpu/fxarc'), { recursive: true });
    for (const n of NAMES) fs.writeFileSync(path.join(root, 'cpu/fxarc', n), OLD(n));
  };
  /** Windows-style refusal when the NEW mid.bin is renamed into place, `times` times. */
  const refuseMid = (t, code, times = Infinity) => {
    const real = fs.renameSync;
    let left = times;
    t.mock.method(fs, 'renameSync', (from, to) => {
      if (to.endsWith(path.join('fxarc', 'mid.bin')) && from.includes(`${path.sep}out${path.sep}`) && left > 0) {
        left -= 1;
        throw Object.assign(new Error(`${code}: rename refused`), { code });
      }
      return real(from, to);
    });
  };

  test('a rename that keeps failing leaves every old file in place and no temp folder', async (t) => {
    const { root, installs, installer } = setup(ARC, { extract: fakeExtract(goodEntries()) });
    putOld(root);
    refuseMid(t, 'EPERM');
    const res = await installer.install('local-fx-arc', 'int8');
    assert.strictEqual(res.success, false);
    for (const n of NAMES) assert.deepStrictEqual(read(root, `cpu/fxarc/${n}`), OLD(n), `${n} is still the old one`);
    assert.deepStrictEqual(rootEntries(root), ['cpu', 'cpu/fxarc', 'cpu/fxarc/big.bin', 'cpu/fxarc/mid.bin', 'cpu/fxarc/tok.txt']);
    assert.deepStrictEqual(installs.recs, {});
  });

  test('a first install that cannot finish leaves no model file behind', async (t) => {
    const { root, installer } = setup(ARC, { extract: fakeExtract(goodEntries()) });
    refuseMid(t, 'EBUSY');
    const res = await installer.install('local-fx-arc', 'int8');
    assert.strictEqual(res.success, false);
    assert.deepStrictEqual(rootEntries(root).filter((e) => /\.(bin|txt)$/.test(e)), []);
  });

  test('a short-lived refusal is retried and the new files land', async (t) => {
    const { root, installer, host } = setup(ARC, { extract: fakeExtract(goodEntries()) });
    putOld(root);
    refuseMid(t, 'EBUSY', 2);
    const res = await installer.install('local-fx-arc', 'int8', { force: true });
    assert.strictEqual(res.success, true, JSON.stringify(res));
    for (const n of NAMES) assert.deepStrictEqual(read(root, `cpu/fxarc/${n}`), BODIES[n]);
    assert.strictEqual(host.gets.length, 1, 'retried the rename, not the download');
  });
});

describe('two installs of one model at once', () => {
  test('neither sweeps away the other\'s temp folder', async () => {
    const { installFromArchive } = require('../app/main/model-archive');
    const root = mk('mvp-arc-race-');
    const opts = {
      root, row: { storeKey: 'fxarc' }, files: [{ name: 'cpu/a.bin', upstream: 'a.bin' }], archive: { url: URL_, bytes: 1, strip: 1, root: '' },
      download: async (_u, p) => { await new Promise((r) => setTimeout(r, 20)); fs.writeFileSync(p, 'x'); },
      extract: fakeExtract({ 'a.bin': 'x' }),
    };
    await Promise.all([installFromArchive(opts), installFromArchive(opts)]);
    assert.deepStrictEqual(fs.readdirSync(root), ['cpu']);
  });
});

describe('the system tar extractor', () => {
  test('builds the tar command: -xf archive -C dest --strip-components N and exact members', async () => {
    const seen = [];
    const spawnImpl = (bin, args) => {
      seen.push([bin, args]);
      const { EventEmitter } = require('events');
      const c = new EventEmitter(); c.stderr = new EventEmitter();
      setImmediate(() => c.emit('close', 0));
      return c;
    };
    await extractWithTar({ archive: '/a/b.tar.bz2', dest: '/d', strip: 1, members: ['top/x', 'top/y'], tarBin: 'TAR', spawnImpl });
    assert.deepStrictEqual(seen, [['TAR', ['-xf', '/a/b.tar.bz2', '-C', '/d', '--strip-components=1', 'top/x', 'top/y']]]);
  });

  test('a non-zero exit becomes EXTRACT_FAILED with a short stderr', async () => {
    const spawnImpl = () => {
      const { EventEmitter } = require('events');
      const c = new EventEmitter(); c.stderr = new EventEmitter();
      setImmediate(() => { c.stderr.emit('data', 'bzip2: Data integrity error\n'); c.emit('close', 2); });
      return c;
    };
    await assert.rejects(extractWithTar({ archive: 'a', dest: 'd', strip: 1, members: ['m'], tarBin: 'T', spawnImpl }),
      (e) => e.code === 'EXTRACT_FAILED' && /code 2: bzip2: Data integrity error/.test(e.message));
  });

  test('a missing tar binary is EXTRACT_FAILED, never a throw', async () => {
    await assert.rejects(extractWithTar({ archive: 'a', dest: '/tmp', strip: 1, members: ['m'], tarBin: '/no/such/tar' }),
      (e) => e.code === 'EXTRACT_FAILED');
  });

  test('Windows uses its own System32 tar.exe when present, else tar', () => {
    assert.strictEqual(defaultTarBin('win32', { SystemRoot: 'C:\\Windows' }, () => true), path.join('C:\\Windows', 'System32', 'tar.exe'));
    assert.strictEqual(defaultTarBin('win32', { SystemRoot: 'C:\\Windows' }, () => false), 'tar');
    assert.strictEqual(defaultTarBin('linux', {}, () => true), 'tar');
  });

  test('memberOf joins the archive root; an empty root is the bare name', () => {
    assert.strictEqual(memberOf({ root: 'r' }, 'f'), 'r/f');
    assert.strictEqual(memberOf({ root: '' }, 'f'), 'f');
  });

  test('sweepTemp removes only this model\'s leftover temp folders', () => {
    const root = mk('mvp-arc-sweep-');
    fs.mkdirSync(path.join(root, `${TMP_PREFIX}fxarc-AAAA`));
    fs.mkdirSync(path.join(root, `${TMP_PREFIX}other-BBBB`));
    fs.mkdirSync(path.join(root, 'cpu'));
    sweepTemp(root, 'fxarc');
    assert.deepStrictEqual(fs.readdirSync(root).sort(), [`${TMP_PREFIX}other-BBBB`, 'cpu']);
  });
});

describe('archive install with the real tar and a real tar.bz2', { skip: !hasTar && 'tar/bzip2 not available' }, () => {
  test('extracts only the listed files into cpu/<storeKey>/, nothing else, no temp folder', async () => {
    const arc = buildArchive();
    const { root, installs, installer } = setup(arc);
    const res = await installer.install('local-fx-arc', 'int8');
    assert.strictEqual(res.success, true, JSON.stringify(res));
    assert.deepStrictEqual(rootEntries(root), ['cpu', 'cpu/fxarc', 'cpu/fxarc/big.bin', 'cpu/fxarc/mid.bin', 'cpu/fxarc/tok.txt']);
    assert.deepStrictEqual(read(root, 'cpu/fxarc/tok.txt'), BODIES['tok.txt']);
    assert.ok(!fs.existsSync(path.join(root, 'cpu/fxarc/extra.txt')));
    assert.strictEqual(installs.recs['local-fx-arc/int8'].files.length, 3);
  });

  test('a corrupt archive (right size and sha256 claimed, bytes damaged) fails and leaves the root empty', async () => {
    const arc = buildArchive();
    const damaged = Buffer.from(arc); damaged[Math.floor(damaged.length / 2)] ^= 0xff;
    const row = archiveRow(arc); // claims the good archive's size and sha256
    row.variants.int8.archive.sha256 = sha(damaged); // so the download check passes and tar must catch it
    const { root, installer } = setup(damaged, { row });
    const res = await installer.install('local-fx-arc', 'int8');
    assert.strictEqual(res.success, false);
    assert.strictEqual(res.code, CODES.EXTRACT_FAILED);
    assert.deepStrictEqual(rootEntries(root), []);
  });

  test('a link named like a listed file inside the archive is refused', async () => {
    const outside = path.join(mk('mvp-arc-out2-'), 'secret');
    fs.writeFileSync(outside, BODIES['mid.bin']);
    const arc = buildArchive((top) => { fs.rmSync(path.join(top, 'mid.bin')); fs.symlinkSync(outside, path.join(top, 'mid.bin')); });
    const { root, installer } = setup(arc);
    const res = await installer.install('local-fx-arc', 'int8');
    assert.strictEqual(res.success, false);
    assert.match(res.error, /not a plain file|no mid\.bin/);
    assert.deepStrictEqual(rootEntries(root), []);
  });

  test('an archive whose top folder differs from the registry has none of the listed files', async () => {
    const arc = buildArchive();
    const row = archiveRow(arc);
    row.variants.int8.archive.root = 'some-other-folder';
    const { root, installer } = setup(arc, { row });
    const res = await installer.install('local-fx-arc', 'int8');
    assert.strictEqual(res.success, false);
    assert.strictEqual(res.code, CODES.EXTRACT_FAILED);
    assert.deepStrictEqual(rootEntries(root), []);
  });
});

describe('registry rules for archive rows', () => {
  const clone = (o) => JSON.parse(JSON.stringify(o));
  const base = () => { const d = clone(require('../app/stt/model-registry.json')); return d; };
  const redux = (d) => d.models.find((m) => m.variants && m.variants.int8 && m.variants.int8.archive);
  const errs = (d) => reg.validate(d).errors.join('\n');

  test('the shipped archive row validates and names every file it takes', () => {
    const d = base();
    const r = redux(d);
    assert.ok(r, 'a shipped row has an archive');
    assert.strictEqual(errs(d), '');
    assert.deepStrictEqual(r.variants.int8.archive.files.slice().sort(), r.variants.int8.files.map((f) => f.name).sort());
  });

  test('a bad archive descriptor is rejected', () => {
    for (const [mutate, re] of [
      [(a) => { a.url = 'http://x/a.tar.bz2'; }, /url must be https/],
      [(a) => { a.sha256 = 'abc'; }, /sha256/],
      [(a) => { a.bytes = 0; }, /bytes/],
      [(a) => { a.format = 'zip'; }, /format/],
      [(a) => { a.strip = -1; }, /strip/],
      [(a) => { a.root = '../up'; }, /root/],
      [(a) => { a.files = ['../evil']; }, /files/],
      [(a) => { a.files = a.files.slice(1); }, /exactly the variant's files/],
    ]) {
      const d = base();
      mutate(redux(d).variants.int8.archive);
      assert.match(errs(d), re, String(re));
    }
  });

  test('an archive file needs bytes and sha256 so each can be proven', () => {
    const d = base();
    redux(d).variants.int8.files[0].sha256 = null;
    assert.match(errs(d), /needs bytes and sha256/);
  });

  test('evidence rule: a ready CPU row needs a record; an unavailable row needs blocked + a URL', () => {
    const d = base();
    const ready = d.models.find((m) => m.engine === 'local' && m.status === 'ready' && !m.bundled);
    delete ready.evidence;
    assert.match(errs(d), /needs an evidence record/);

    const e = base();
    const bad = e.models.find((m) => m.status === 'unavailable');
    bad.blockerSource = 'see notes';
    assert.match(errs(e), /needs a blockerSource URL/);
    bad.blockerSource = 'https://example.org/x'; bad.blocked = false;
    assert.match(errs(e), /blocked: true/);
  });

  test('evidence must be a real record', () => {
    const d = base();
    const r = d.models.find((m) => m.evidence);
    r.evidence.wer = 'zero';
    assert.match(errs(d), /evidence needs/);
  });

  test('no shipped status text calls a row unproven', () => {
    for (const r of reg.list()) assert.doesNotMatch(r.statusReason || '', /unproven/i, r.id);
  });
});
