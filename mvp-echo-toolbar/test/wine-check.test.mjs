// Unit tests for the pure parts of the local test chain (scripts/wine-check.mjs,
// scripts/lib/test-models.mjs). No Wine, no network, no model downloads.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import {
  mapArg, mapArgs, wineEnv, defaultPrefix, normalizeText, wer, wavSeconds, shortReason, pickReason,
  decideRow, formatRow, decideControl, parseSherpaVersion, bundledSherpaVersion, compareVersions, RELATIVE_DATA_MIN, summarize, selectRows, parseArgs, makeWineSpawn, REF_DIR,
} from '../scripts/wine-check.mjs';
import { cacheRoot, planFiles, fileState, ensureModel } from '../scripts/lib/test-models.mjs';

const require = createRequire(import.meta.url);
const registry = require('../app/stt/model-registry');
const loaders = require('../app/stt/adapters/loaders');

test('mapArg maps absolute paths to Z: and leaves everything else alone', () => {
  assert.equal(mapArg('--encoder=/a/b c/e.onnx'), '--encoder=Z:/a/b c/e.onnx');
  assert.equal(mapArg('/tmp/x.wav'), 'Z:/tmp/x.wav');
  assert.equal(mapArg('--num-threads=4'), '--num-threads=4');
  assert.equal(mapArg('--model-type=nemo_transducer'), '--model-type=nemo_transducer');
});

test('the args come from the app loader, only the path syntax is changed', () => {
  const row = registry.get('local-fluid-speech-pro');
  const files = [
    { arg: '--encoder', path: '/c/cpu/fluidpro/encoder-model.int8.onnx' },
    { arg: '--decoder', path: '/c/cpu/fluidpro/decoder.int8.onnx' },
    { arg: '--joiner', path: '/c/cpu/fluidpro/joiner.int8.onnx' },
    { arg: '--tokens', path: '/c/cpu/fluidpro/vocab.txt' },
  ];
  const built = loaders.getLoader(row.loader).buildArgs({ files, audioPath: '/tmp/a.wav', numThreads: 4 });
  assert.ok(built.ok);
  assert.deepEqual(mapArgs(built.args), [
    '--encoder=Z:/c/cpu/fluidpro/encoder-model.int8.onnx',
    '--decoder=Z:/c/cpu/fluidpro/decoder.int8.onnx',
    '--joiner=Z:/c/cpu/fluidpro/joiner.int8.onnx',
    '--tokens=Z:/c/cpu/fluidpro/vocab.txt',
    '--model-type=nemo_transducer', '--num-threads=4', 'Z:/tmp/a.wav',
  ]);
});

test('makeWineSpawn runs wine with the exe, mapped args, the given cwd and the wine environment', () => {
  let seen;
  const fake = (cmd, args, opts) => { seen = { cmd, args, opts }; return {}; };
  const sp = makeWineSpawn({ prefix: '/h/.cache/p', spawnFn: fake, baseEnv: { PATH: '/bin' } });
  sp('/bin/x.exe', ['--tokens=/m/t.txt', '/tmp/a.wav'], { cwd: '/m', env: { PATH: '/bindir:/bin' } });
  assert.equal(seen.cmd, 'wine');
  assert.deepEqual(seen.args, ['/bin/x.exe', '--tokens=Z:/m/t.txt', 'Z:/tmp/a.wav']);
  assert.equal(seen.opts.cwd, '/m');
  assert.equal(seen.opts.env.WINEPREFIX, '/h/.cache/p');
  assert.equal(seen.opts.env.WINEDEBUG, '-all');
  assert.equal(seen.opts.env.WINEARCH, 'win64');
  assert.equal(seen.opts.env.PATH, '/bindir:/bin');
});

test('wineEnv and defaultPrefix: the prefix lives under $HOME/.cache and can be overridden', () => {
  // native path semantics: the module joins with path.join, so expect the same on every OS
  assert.equal(defaultPrefix({}, '/home/u'), path.join('/home/u', '.cache', 'mvp-echo-wine'));
  assert.equal(defaultPrefix({ MVP_WINE_PREFIX: '/home/u/x' }, '/home/u'), '/home/u/x');
  assert.equal(wineEnv({ A: '1' }, '/p').A, '1');
  assert.equal(cacheRoot({}, '/home/u'), path.join('/home/u', '.cache', 'mvp-echo-test-models'));
  assert.equal(cacheRoot({ MVP_TEST_MODELS_DIR: '/d' }, '/home/u'), '/d');
});

test('normalizeText lower-cases and strips punctuation', () => {
  assert.equal(normalizeText('Hello, World!  It\'s "OK".'), 'hello world its ok');
  assert.equal(normalizeText('  '), '');
});

test('wer: identical, one substitution, deletions, insertions, empty reference', () => {
  assert.equal(wer('The cat sat.', 'the cat SAT'), 0);
  assert.equal(wer('the cat sat', 'the dog sat'), 1 / 3);
  assert.equal(wer('the cat sat', 'the sat'), 1 / 3);
  assert.equal(wer('the cat', 'the big cat'), 1 / 2);
  assert.equal(wer('a b c d', ''), 1);
  assert.equal(wer('', ''), 0);
  assert.equal(wer('', 'x'), 1);
});

test('wavSeconds reads the data chunk of a PCM wav; the reference clip is a real 16 kHz clip', () => {
  const b = Buffer.alloc(44 + 32000);
  b.write('RIFF', 0); b.write('WAVE', 8); b.write('fmt ', 12); b.writeUInt32LE(16, 16);
  b.writeUInt32LE(32000, 28); b.write('data', 36); b.writeUInt32LE(32000, 40);
  assert.equal(wavSeconds(b), 1);
  assert.equal(wavSeconds(Buffer.from('nope')), 0);
  const ref = fs.readFileSync(path.join(REF_DIR, 'ref.wav'));
  assert.ok(wavSeconds(ref) > 3 && wavSeconds(ref) < 30);
  assert.ok(normalizeText(fs.readFileSync(path.join(REF_DIR, 'ref.txt'), 'utf8')).split(' ').length > 5);
});

test('shortReason is one line and capped; pickReason finds the failure line and drops colour/timestamps', () => {
  assert.equal(shortReason('a\n  b'), 'a b');
  assert.ok(shortReason('x'.repeat(500)).length <= 110);
  const err = 'sherpa-onnx exited with code 3: config line\n\x1b[1;31m2026-12-15 19:18:22.8 [E:onnxruntime:, s.cc:1 Initialize] Exception during initialization: file_size: cannot find a.data\x1b[m\nlast line';
  const r = pickReason(err);
  assert.match(r, /^sherpa-onnx exited with code 3: Exception during initialization/);
  assert.ok(!r.includes('\x1b') && !r.includes('2026'));
});

const good = { id: 'm1', loadOk: true, loadMs: 1234.4, dictOk: true, dictMs: 3300, audioSec: 6.6, wer: 0.05, words: 18, maxWer: 0.3 };

test('decideRow: pass, and each way to fail', () => {
  const pass = decideRow(good);
  assert.equal(pass.pass, true);
  assert.equal(pass.rtf, 0.5);
  assert.equal(decideRow({ ...good, wer: 0.5 }).pass, false);
  assert.match(decideRow({ ...good, wer: 0.5 }).reason, /wer above/);
  assert.match(decideRow({ ...good, loadOk: false, loadReason: 'boom' }).reason, /load proof failed: boom/);
  assert.match(decideRow({ ...good, dictOk: false, dictReason: 'nope' }).reason, /dictation failed: nope/);
  assert.match(decideRow({ ...good, words: 0 }).reason, /empty transcript/);
  assert.match(decideRow({ id: 'x', setupReason: 'no source', maxWer: 0.3 }).reason, /no source/);
  assert.equal(decideRow({ id: 'x', setupReason: 'no source', maxWer: 0.3 }).pass, false);
});

test('formatRow prints the one-line contract, with no transcript text', () => {
  assert.equal(formatRow(decideRow(good)), 'PASS m1 load=1234ms rtf=0.50 wer=0.05 words=18 reason=ok');
  assert.match(formatRow(decideRow({ id: 'x', setupReason: 'r', maxWer: 0.3 })), /^FAIL x load=n\/a rtf=n\/a wer=n\/a words=0 reason=r$/);
});

test('decideControl (sherpa < 2.0.4 or unknown): a sidecar row must fail with the wrong cwd; a flat row is skipped', () => {
  const sidecar = registry.get('local-fluid-speech-pro');
  const flat = registry.get('local-fast');
  for (const v of [null, '1.12.23']) {
    assert.equal(decideControl(sidecar, { success: false, error: 'Exception during initialization' }, v).ok, true);
    assert.match(decideControl(sidecar, { success: false, error: 'x' }, v).text, /^CONTROL-OK .*failed as expected/);
    const blind = decideControl(sidecar, { success: true }, v);
    assert.equal(blind.ok, false);
    assert.match(blind.text, /^CONTROL-FAIL /);
  }
  const skipped = decideControl(flat, { success: true }, '2.0.4');
  assert.equal(skipped.applicable, false);
  assert.equal(skipped.ok, true);
});

test('decideControl (sherpa >= 2.0.4): .data is read relative to the model, so the wrong cwd must still load', () => {
  const sidecar = registry.get('local-fluid-speech-pro');
  for (const v of ['2.0.4', '2.0.5', '2.1.0']) {
    const ok = decideControl(sidecar, { success: true }, v);
    assert.equal(ok.ok, true);
    assert.match(ok.text, /^CONTROL-OK .*tolerated/);
    const bad = decideControl(sidecar, { success: false, error: 'boom' }, v);
    assert.equal(bad.ok, false);
    assert.match(bad.text, /^CONTROL-FAIL .*expected: no crash/);
  }
});

test('sherpa version: parsed from the c-api dll literal, compared numerically', () => {
  assert.equal(parseSherpaVersion(Buffer.from('abc\x001.12.23\x00def')), '1.12.23');
  assert.equal(parseSherpaVersion(Buffer.from('no version here')), null);
  assert.equal(bundledSherpaVersion(path.join(os.tmpdir(), 'no-such-dir-for-wine-check')), null);
  assert.equal(compareVersions('2.0.4', '2.0.4'), 0);
  assert.equal(compareVersions('1.12.23', RELATIVE_DATA_MIN), -1);
  assert.equal(compareVersions('2.0.10', '2.0.4'), 1);
  assert.equal(compareVersions('2.1', '2.0.4'), 1);
});

test('summarize: non-zero exit on any FAIL, on a blind control, and on zero rows', () => {
  const p = decideRow(good); const f = decideRow({ ...good, wer: 1 });
  assert.equal(summarize([p], []).exitCode, 0);
  assert.equal(summarize([p, f], []).exitCode, 1);
  assert.equal(summarize([p], [{ ok: false }]).exitCode, 1);
  assert.equal(summarize([], []).exitCode, 1);
  assert.match(summarize([p, f], []).line, /^SUMMARY FAIL rows=2 passed=1 failed=1 controls_failed=0$/);
});

test('selectRows: CPU rows that are not unavailable; the registry decides', () => {
  const ids = selectRows(registry).map((r) => r.id);
  assert.ok(ids.length >= 2);
  for (const r of selectRows(registry)) assert.ok(r.engine === 'local' && r.status !== 'unavailable');
  assert.deepEqual(selectRows(registry, ids[0]).map((r) => r.id), [ids[0]]);
  assert.deepEqual(selectRows(registry, 'no-such-row'), []);
});

test('parseArgs: defaults, options, errors', () => {
  const d = parseArgs([]);
  assert.equal(d.control, true); assert.equal(d.maxWer, 0.3); assert.equal(d.row, null);
  const o = parseArgs(['--row', 'a', '--max-wer', '0.1', '--seed-dir', '/s', '--no-control']);
  assert.deepEqual([o.row, o.maxWer, o.seedDir, o.control], ['a', 0.1, '/s', false]);
  assert.match(parseArgs(['--bogus']).error, /unknown argument/);
  assert.match(parseArgs(['--max-wer', 'x']).error, /number/);
});

// ── model cache logic (fake manifest, downloader and source; a temp dir) ─────

const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const A = Buffer.from('alpha-bytes'); const B = Buffer.from('beta');
const fakeRow = { id: 'fake-row', defaultVariant: 'v' };
function fakeDeps({ source = { kind: 'huggingface', base: 'https://h/x', reason: null }, shaA = sha(A), shaB = sha(B), calls = [] } = {}) {
  return {
    calls,
    manifestFromRow: () => ({ v: [
      { name: 'cpu/fake/a.bin', upstream: 'a.bin', bytes: A.length, sha256: shaA },
      { name: 'cpu/fake/b.bin', upstream: 'b.bin', bytes: B.length, sha256: shaB },
    ] }),
    sourceFor: () => source,
    sourceUrls: (_r, f, s) => ({ url: `${s.base}/${f.upstream}` }),
    downloadFile: async (url, dest, o) => {
      calls.push({ url, bytes: o.expectedBytes, sha256: o.sha256 });
      fs.writeFileSync(dest, url.endsWith('a.bin') ? A : B);
    },
    sha256File: async (f) => sha(fs.readFileSync(f)),
  };
}
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'wc-test-'));

test('ensureModel downloads missing files with size and sha256 from the registry, then reuses them', async () => {
  const root = tmp();
  try {
    const deps = fakeDeps();
    const first = await ensureModel(fakeRow, { root, deps });
    assert.equal(first.ok, true);
    assert.deepEqual(first.fetched, ['a.bin', 'b.bin']);
    assert.deepEqual(deps.calls.map((c) => [c.url, c.bytes, c.sha256]), [
      ['https://h/x/a.bin', A.length, sha(A)], ['https://h/x/b.bin', B.length, sha(B)],
    ]);
    const second = await ensureModel(fakeRow, { root, deps });
    assert.deepEqual([second.ok, second.fetched, second.reused], [true, [], ['a.bin', 'b.bin']]);
    assert.equal(deps.calls.length, 2, 'no second download');
    fs.writeFileSync(path.join(root, 'cpu/fake/b.bin'), 'x'); // wrong size
    const third = await ensureModel(fakeRow, { root, deps });
    assert.deepEqual(third.fetched, ['b.bin']);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('ensureModel refuses a row with no source, and a file with no sha256', async () => {
  const root = tmp();
  try {
    const none = await ensureModel(fakeRow, { root, deps: fakeDeps({ source: { kind: 'none', base: null, reason: 'not mirrored' } }) });
    assert.equal(none.ok, false);
    assert.match(none.reason, /no download source.*not mirrored/);
    const unhashed = await ensureModel(fakeRow, { root, deps: fakeDeps({ shaB: null }) });
    assert.equal(unhashed.ok, false);
    assert.match(unhashed.reason, /no sha256.*b\.bin/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('ensureModel seeds from a local folder only when the sha256 matches, else downloads', async () => {
  const root = tmp(); const seed = tmp();
  try {
    fs.writeFileSync(path.join(seed, 'a.bin'), A);                 // right bytes
    fs.writeFileSync(path.join(seed, 'b.bin'), Buffer.from('BETA')); // same size, wrong content
    const deps = fakeDeps();
    const r = await ensureModel(fakeRow, { root, seedDir: seed, deps });
    assert.equal(r.ok, true);
    assert.deepEqual(r.seeded, ['a.bin']);
    assert.deepEqual(r.fetched, ['b.bin']);
    assert.equal(fs.readFileSync(path.join(root, 'cpu/fake/b.bin')).toString(), 'beta');
  } finally { fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(seed, { recursive: true, force: true }); }
});

test('ensureModel reports a failed download without throwing', async () => {
  const root = tmp();
  try {
    const deps = fakeDeps();
    deps.downloadFile = async () => { throw new Error('connection reset'); };
    const r = await ensureModel(fakeRow, { root, deps });
    assert.deepEqual([r.ok, /a\.bin failed: connection reset/.test(r.reason)], [false, true]);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('planFiles / fileState use the real registry manifest: store names under cpu/<storeKey>', () => {
  const plan = planFiles(registry.get('local-fluid-speech-pro'), 'int8', '/root');
  assert.ok(plan.ok);
  assert.equal(plan.files.length, 7);
  assert.ok(plan.files.every((f) => f.dest.startsWith(path.join('/root', 'cpu', 'fluidpro') + path.sep) && f.sha256 && f.bytes));
  assert.equal(fileState({ dest: '/nonexistent/x', bytes: 1 }), 'missing');
  assert.equal(fileState({ dest: 'x', bytes: 5 }, () => ({ size: 4 })), 'wrong-size');
  assert.equal(fileState({ dest: 'x', bytes: 5 }, () => ({ size: 5 })), 'ok');
});

// ── archive rows go through the app's archive installer ──────────────────────

test('ensureModel installs an archive row through installFromArchive, then reuses the files', async () => {
  const root = tmp();
  try {
    const seen = [];
    const archive = { url: 'https://h/pack.tar.bz2', bytes: 99, sha256: sha('p'), strip: 1, root: 'top', files: ['a.bin', 'b.bin'] };
    const deps = {
      ...fakeDeps(),
      archiveFromRow: () => archive,
      sourceFor: () => { throw new Error('an archive row must not look up a file source'); },
      downloadFile: 'the-app-downloader',
      installFromArchive: async (o) => {
        seen.push({ files: o.files.map((f) => [f.name, f.upstream, f.bytes, f.sha256]), archive: o.archive, download: o.download, root: o.root });
        for (const f of o.files) {
          fs.mkdirSync(path.dirname(path.join(o.root, f.name)), { recursive: true });
          fs.writeFileSync(path.join(o.root, f.name), f.upstream === 'a.bin' ? A : B);
        }
        return { moved: o.files.map((f) => f.name) };
      },
    };
    const first = await ensureModel(fakeRow, { root, deps });
    assert.equal(first.ok, true);
    assert.equal(seen.length, 1);
    assert.deepEqual(seen[0].files, [
      ['cpu/fake/a.bin', 'a.bin', A.length, sha(A)], ['cpu/fake/b.bin', 'b.bin', B.length, sha(B)],
    ]);
    assert.equal(seen[0].archive, archive);
    assert.equal(seen[0].download, 'the-app-downloader');
    const second = await ensureModel(fakeRow, { root, deps });
    assert.deepEqual([second.ok, second.fetched], [true, []]);
    assert.equal(seen.length, 1, 'present files are not fetched again');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('ensureModel reports a failed archive install without throwing', async () => {
  const root = tmp();
  try {
    const deps = {
      ...fakeDeps(), archiveFromRow: () => ({ url: 'https://h/p', bytes: 1, sha256: sha('p'), strip: 1, root: '', files: [] }),
      installFromArchive: async () => { throw new Error('tar exited with code 2'); },
    };
    const r = await ensureModel(fakeRow, { root, deps });
    assert.equal(r.ok, false);
    assert.match(r.reason, /archive install of fake-row failed: tar exited with code 2/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('the shipped Redux-style archive row plans its four files under cpu/<storeKey>/ with the archive file names', () => {
  const row = registry.list().find((r) => r.variants && r.variants.int8 && r.variants.int8.archive);
  assert.ok(row, 'a shipped row has an archive');
  const plan = planFiles(row, 'int8', '/root');
  assert.equal(plan.ok, true);
  assert.deepEqual(plan.files.map((f) => f.upstream), row.variants.int8.archive.files);
  assert.ok(plan.files.every((f) => f.dest.startsWith(path.join('/root', 'cpu', row.storeKey))));
});
