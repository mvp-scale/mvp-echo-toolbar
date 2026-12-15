/** scripts/mirror-model.mjs: row skeleton, hashing, print-only default, gated upload. All network faked. */
import { test, describe } from 'node:test';
import assert from 'node:assert';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const require = createRequire(import.meta.url);
const registry = require('../app/stt/model-registry.js');
const M = await import('../scripts/mirror-model.mjs');

const sha = (b) => createHash('sha256').update(b).digest('hex');
const BIG = Buffer.from('0123456789abcdefghij'); // 20 bytes, treated as "big" with partBytes 8
const SMALL = Buffer.from('{"hello":"config"}');
const TOK = Buffer.from('a\nb\nc\n');
const COMMIT = 'c0ffee1234567890c0ffee1234567890c0ffee12';

const api = {
  sha: COMMIT,
  cardData: { license: 'cc-by-4.0' },
  siblings: [
    { rfilename: '.gitattributes', size: 10 },
    { rfilename: 'README.md', size: 10 },
    { rfilename: 'model.onnx', size: BIG.length, lfs: { sha256: sha(BIG), size: BIG.length } },
    { rfilename: 'config.json', size: SMALL.length },
    { rfilename: 'tokens.txt', size: TOK.length },
  ],
};
const bodies = { 'model.onnx': BIG, 'config.json': SMALL, 'tokens.txt': TOK };

function makeFetch({ calls = [], apiStatus = 200 } = {}) {
  return async (url) => {
    calls.push(url);
    if (url.includes('/api/models/')) {
      return apiStatus === 200 ? new Response(JSON.stringify(api), { status: 200 }) : new Response('x', { status: apiStatus });
    }
    const name = url.split(`/resolve/${COMMIT}/`)[1];
    return bodies[name] ? new Response(bodies[name]) : new Response('nope', { status: 404 });
  };
}
const sink = () => { const s = { out: '', err: '' }; s.o = (x) => { s.out += x; }; s.e = (x) => { s.err += x; }; return s; };

describe('parseSpec / parseArgs / selectFiles', () => {
  test('parses repo@rev, defaults rev to main, rejects junk', () => {
    assert.deepStrictEqual(M.parseSpec('org/name@abc'), { repo: 'org/name', rev: 'abc' });
    assert.deepStrictEqual(M.parseSpec('org/name'), { repo: 'org/name', rev: 'main' });
    assert.strictEqual(M.parseSpec('nonsense'), null);
    assert.strictEqual(M.parseSpec(undefined), null);
  });
  test('parseArgs rejects unknown options and missing values', () => {
    assert.match(M.parseArgs(['a/b', '--bogus']).error, /unknown/);
    assert.match(M.parseArgs(['a/b', '--key']).error, /needs a value/);
    assert.strictEqual(M.parseArgs(['a/b', '--upload']).flags.upload, true);
  });
  test('default selection drops dotfiles and docs; --include globs override', () => {
    assert.deepStrictEqual(M.selectFiles(api.siblings).map((s) => s.rfilename), ['model.onnx', 'config.json', 'tokens.txt']);
    assert.deepStrictEqual(M.selectFiles(api.siblings, '*.txt,README.md').map((s) => s.rfilename), ['README.md', 'tokens.txt']);
  });
});

describe('dry run (default) prints a registry row and never uploads', () => {
  test('row has LFS hash, computed hash for non-LFS files, pinned commit, and passes the registry validator once filled', async () => {
    const s = sink();
    const runs = [];
    const r = await M.main(['org/name@main', '--key', 'demo', '--engine', 'webgpu', '--model-version', 'v1'], {
      fetch: makeFetch(), run: async (a) => { runs.push(a); return { code: 0, stdout: '', stderr: '' }; }, out: s.o, err: s.e,
    });
    assert.strictEqual(r.code, 0);
    assert.deepStrictEqual(runs, [], 'gh must not be called without --upload');
    const row = JSON.parse(s.out);
    assert.strictEqual(row.id, 'webgpu-demo');
    assert.strictEqual(row.storeKey, 'demo');
    assert.deepStrictEqual(row.upstream, { repo: 'org/name', revision: COMMIT });
    assert.deepStrictEqual(row.mirror, { tag: 'models-demo-v1' });
    assert.strictEqual(row.status, 'experimental');
    assert.strictEqual(row.licence.spdx, 'CC-BY-4.0');
    const files = row.variants.default.files;
    assert.deepStrictEqual(files.map((f) => f.name), ['model.onnx', 'config.json', 'tokens.txt']);
    assert.strictEqual(files[0].sha256, sha(BIG));
    assert.strictEqual(files[1].sha256, sha(SMALL));
    assert.strictEqual(files[1].bytes, SMALL.length);
    assert.strictEqual(files[2].sha256, sha(TOK));
    assert.match(s.err, /print-only/);
    assert.match(s.err, /"TODO"/);

    // Fill the TODO fields a human fills; the registry validator must then accept the row.
    const loader = Object.entries(registry.LOADERS).find(([, l]) => l.engine === 'webgpu' && l.runtime)[0];
    const filled = JSON.parse(JSON.stringify(row));
    filled.loader = loader;
    assert.strictEqual(row.short, 'TODO', 'the compact name is left for a human');
    filled.short = 'Demo';
    for (const f of filled.variants.default.files) f.key = 'someKey';
    const v = registry.validate({ models: [filled] });
    assert.deepStrictEqual(v.errors, []);
  });

  test('--dry-run is accepted; the unfilled skeleton is rejected by the validator (loader TODO)', async () => {
    const s = sink();
    const r = await M.main(['org/name@main', '--key', 'demo', '--dry-run'], { fetch: makeFetch(), out: s.o, err: s.e });
    assert.strictEqual(r.code, 0);
    const v = registry.validate({ models: [JSON.parse(s.out)] });
    assert.ok(v.errors.some((e) => /unknown loader/.test(e)));
  });

  test('large files get .partN names within the part size', () => {
    assert.deepStrictEqual(M.partNames('m.data', 20, 8), ['m.data.part0', 'm.data.part1', 'm.data.part2']);
    assert.strictEqual(M.partNames('m.data', 8, 8), null);
  });
});

describe('argument and failure handling', () => {
  test('missing key / bad spec / contradiction exit 2 without network', async () => {
    const calls = [];
    for (const argv of [['org/name@x'], ['bad', '--key', 'k'], ['org/name@x', '--key', 'k', '--upload', '--dry-run'], ['org/name@x', '--key', 'k', '--engine', 'gpu']]) {
      const s = sink();
      assert.strictEqual((await M.main(argv, { fetch: makeFetch({ calls }), out: s.o, err: s.e })).code, 2, argv.join(' '));
    }
    assert.deepStrictEqual(calls, []);
  });
  test('HF API failure returns code 1 and prints no row', async () => {
    const s = sink();
    const r = await M.main(['org/name@x', '--key', 'k'], { fetch: makeFetch({ apiStatus: 404 }), out: s.o, err: s.e });
    assert.strictEqual(r.code, 1);
    assert.strictEqual(s.out, '');
    assert.match(s.err, /404/);
  });
});

describe('--upload', () => {
  test('creates the release if missing, verifies hashes, splits big files, uploads with gh', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mm-test-'));
    try {
      const s = sink();
      const runs = [];
      const run = async (a) => {
        runs.push(a);
        if (a[0] === 'release' && a[1] === 'view') return { code: 1, stdout: '', stderr: 'not found' };
        if (a[0] === 'release' && a[1] === 'upload') {
          // pieces exist at upload time; capture their content
          a.__contents = await Promise.all(a.slice(3).filter((x) => !x.startsWith('--')).map((p) => readFile(p)));
        }
        return { code: 0, stdout: '', stderr: '' };
      };
      const r = await M.main(['org/name@main', '--key', 'demo', '--model-version', 'v1', '--include', 'model.onnx,tokens.txt', '--upload', '--workdir', dir], {
        fetch: makeFetch(), run, out: s.o, err: s.e, partBytes: 8,
      });
      assert.strictEqual(r.code, 0, s.err);
      assert.deepStrictEqual(runs.map((a) => a.slice(0, 3)), [
        ['release', 'view', 'models-demo-v1'],
        ['release', 'create', 'models-demo-v1'],
        ['release', 'upload', 'models-demo-v1'],
        ['release', 'upload', 'models-demo-v1'],
      ]);
      const bigUpload = runs[2];
      assert.ok(bigUpload.includes('--clobber'));
      assert.strictEqual(bigUpload.filter((x) => x.includes('.part')).length, 3);
      assert.strictEqual(Buffer.concat(bigUpload.__contents).toString(), BIG.toString(), 'parts concatenate back to the original');
      assert.deepStrictEqual(JSON.parse(s.out).variants.default.files[0].parts, ['model.onnx.part0', 'model.onnx.part1', 'model.onnx.part2']);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  test('a hash mismatch aborts before uploading that file', async () => {
    const s = sink();
    const runs = [];
    const bad = async (url) => (url.includes('/resolve/') && url.endsWith('model.onnx') ? new Response('tampered!') : makeFetch()(url));
    const r = await M.main(['org/name@main', '--key', 'demo', '--include', 'model.onnx', '--upload'], {
      fetch: bad, run: async (a) => { runs.push(a); return { code: 0, stdout: '', stderr: '' }; }, out: s.o, err: s.e,
    });
    assert.strictEqual(r.code, 1);
    assert.match(s.err, /does not match/);
    assert.ok(!runs.some((a) => a[1] === 'upload'));
  });

  test('temp download dir is removed when no --workdir is given', async () => {
    const before = (await readdir(tmpdir())).filter((n) => n.startsWith('mirror-model-')).length;
    const s = sink();
    await M.main(['org/name@main', '--key', 'demo', '--include', 'tokens.txt', '--upload'], {
      fetch: makeFetch(), run: async () => ({ code: 0, stdout: '', stderr: '' }), out: s.o, err: s.e,
    });
    const after = (await readdir(tmpdir())).filter((n) => n.startsWith('mirror-model-')).length;
    assert.strictEqual(after, before);
  });
});
