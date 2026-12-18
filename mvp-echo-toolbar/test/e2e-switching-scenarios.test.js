/**
 * Switching e2e, scenarios and harness self-tests (switching-plan section 3a):
 *   A6 supersede, A7 survives the panel, A8 probation;
 *   guards that keep the fakes honest (scaled registry differs from the real one
 *   only in bytes/sha256; the fake host serves every URL the store can build; the
 *   fake sherpa copies the cwd-relative `.data` lookup).
 * Known-red handling is the same as in test/e2e-switching.test.js.
 */
const { describe, test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { REGISTRY, SENTINEL } = require('../testkit/fake-switching-harness');
const {
  cells, runSupersede, runPanelGone, runProbation, CELL_CHECKS, checkA6, checkA7, checkA8, knownRed, staleEntries, SHOW_RED,
} = require('../testkit/fake-switching-checks');
const DATA = require('../app/stt/model-registry.json');
const store = require('../app/main/model-store');
const { createFakeModelHost, contentFor, sha256Of } = require('../testkit/fake-model-host');
const { createFakeSherpa, STACK_BUFFER_OVERRUN } = require('../testkit/fake-sherpa');

/** Define one check as a test, honouring the known-red list. */
function defineCheck({ assertion, from, to, fault, label, run, check }) {
  const red = knownRed(assertion, from, to, fault);
  const name = `${assertion} ${label}${red ? ` [known-red: needs ${red.needs}]` : ''}`;
  test(name, async () => {
    const violations = check(await run());
    if (SHOW_RED && violations.length) console.log(`RED ${name}\n   - ${violations.join('\n   - ')}`);
    if (red) assert.ok(violations.length > 0, `now passing: delete the matching entry (${red.needs}) from test/fixtures/e2e-known-red.json`);
    else assert.deepStrictEqual(violations, [], violations.join('; '));
  });
}
const once = (fn) => { let p; return () => { p = p || fn(); return p; }; };

// ── A6 supersede ──
const SUPERSEDE = [
  { S: 'local-fast', A: 'webgpu-fluid-speech-pro', B: 'webgpu-parakeet-0.6b', mode: 'load' },
  { S: 'local-fast', A: 'webgpu-phonon-2.5-en', B: 'webgpu-parakeet-0.6b', mode: 'download' },
  { S: 'webgpu-parakeet-0.6b', A: 'local-fluid-speech-pro', B: 'local-fast', mode: 'download' },
  // A slow server switch (the only engine-side switch that is genuinely slow): B overtakes it.
  { S: 'local-fast', A: 'srv-a', B: 'webgpu-parakeet-0.6b', mode: 'switch' },
  { S: 'webgpu-parakeet-0.6b', A: 'srv-a', B: 'local-fast', mode: 'switch' },
];
describe('A6 supersede: select A, then B before A finishes', () => {
  for (const sc of SUPERSEDE) {
    const run = once(() => runSupersede(sc));
    defineCheck({
      assertion: 'A6', from: sc.S, to: `${sc.A}>${sc.B}`, fault: sc.mode, label: `${sc.S}: ${sc.A} then ${sc.B} [${sc.mode} in flight]`, run, check: checkA6,
    });
  }
});

// ── A7 survives the panel ──
describe('A7 a switch survives the Settings panel closing', () => {
  for (const S of ['local-fast', 'webgpu-parakeet-0.6b']) {
    for (const T of ['local-fluid-speech-pro', 'webgpu-fluid-speech-pro', 'webgpu-phonon-2.5-en']) {
      const run = once(() => runPanelGone({ S, T }));
      defineCheck({ assertion: 'A7', from: S, to: T, fault: 'none', label: `${S} -> ${T} with no panel`, run, check: checkA7 });
    }
  }
});

// ── A8 probation ──
describe('A8 probation: the first dictation after a commit', () => {
  for (const S of ['webgpu-parakeet-0.6b', 'srv-a']) {
    for (const firstSucceeds of [false, true]) {
      const T = 'local-fast';
      const mode = firstSucceeds ? 'after-success' : 'first-crash';
      const run = once(() => runProbation({ S, T, firstSucceeds }));
      defineCheck({
        assertion: 'A8', from: S, to: T, fault: mode,
        label: `${S} -> ${T}: ${firstSucceeds ? 'a crash after one success does not revert' : 'a crash on the first dictation reverts'}`, run, check: checkA8,
      });
    }
  }
});

// ── The known-red list stays honest ──
test('every known-red entry names at least one real check', () => {
  const all = [];
  for (const [S, T, fault] of cells()) for (const id of Object.keys(CELL_CHECKS)) all.push([id, S, T, fault]);
  for (const sc of SUPERSEDE) all.push(['A6', sc.S, `${sc.A}>${sc.B}`, sc.mode]);
  for (const S of ['local-fast', 'webgpu-parakeet-0.6b']) {
    for (const T of ['local-fluid-speech-pro', 'webgpu-fluid-speech-pro', 'webgpu-phonon-2.5-en']) all.push(['A7', S, T, 'none']);
  }
  for (const S of ['webgpu-parakeet-0.6b', 'srv-a']) for (const m of ['first-crash', 'after-success']) all.push(['A8', S, 'local-fast', m]);
  assert.deepStrictEqual(staleEntries(all), []);
});

// ── Harness self-tests: the fakes copy the real behaviour ──
describe('fake model host and scaled registry', () => {
  const strip = (doc) => {
    const copy = JSON.parse(JSON.stringify(doc));
    for (const row of copy.models) {
      if (row.id === 'webgpu-fluid-speech-pro') { for (const k of ['status', 'statusReason', 'shortReason', 'blocked', 'blockerSource']) delete row[k]; }
      for (const v of Object.values(row.variants)) for (const f of v.files) { delete f.bytes; delete f.sha256; delete f.note; }
    }
    return copy;
  };
  test('the scaled registry differs from the real one only in bytes and sha256', () => {
    const scaled = { models: REGISTRY.list() };
    assert.deepStrictEqual(strip(scaled), strip({ models: DATA.models }));
    for (const row of REGISTRY.list()) {
      for (const v of Object.values(row.variants)) for (const f of v.files) {
        assert.ok(f.bytes <= 65536 + 64, `${row.id}/${f.name} is ${f.bytes} bytes`);
        assert.strictEqual(f.sha256, sha256Of(contentFor(f.name, f.bytes)));
      }
    }
  });

  test('it serves every URL the store can build, at the scaled size, with sidecars and parts', async () => {
    const host = createFakeModelHost({ registry: REGISTRY, store });
    let urls = 0;
    let parts = 0;
    for (const row of REGISTRY.list()) {
      if (row.bundled) continue;
      const source = store.sourceFor(row);
      if (source.kind === 'none') continue;
      for (const files of Object.values(store.manifestFromRow(row))) {
        for (const f of files) {
          const u = store.sourceUrls(row, f, source);
          const list = u.parts || [u.url];
          if (u.parts) parts++;
          let total = 0;
          for (const url of list) {
            const head = await host.fetch(url, { method: 'HEAD' });
            assert.strictEqual(head.status, 200, `HEAD ${url}`);
            total += Number(head.headers.get('content-length'));
            const ranged = await host.fetch(url, { headers: { Range: 'bytes=0-9' } });
            assert.strictEqual(ranged.status, 206);
            assert.strictEqual((await ranged.arrayBuffer()).byteLength, 10);
            urls++;
          }
          assert.strictEqual(total, f.bytes, `${row.id}/${f.upstream}`);
        }
      }
    }
    assert.ok(urls > 20 && parts >= 1, `served ${urls} urls, ${parts} part files`);
    assert.strictEqual((await host.fetch('https://example.test/nope')).status, 404);
  });

  test('faults: drop errors mid-body, sha serves other bytes, 404 refuses', async () => {
    const host = createFakeModelHost({ registry: REGISTRY, store });
    const [url, entry] = [...host.index.entries()].find(([, e]) => e.rowId === 'local-fluid-speech-pro' && e.file === 'encoder-model.int8.onnx');
    host.setFault('local-fluid-speech-pro', { kind: 'sha' });
    const bad = Buffer.from(await (await host.fetch(url)).arrayBuffer());
    assert.strictEqual(bad.length, entry.content.length);
    assert.notDeepStrictEqual(bad, entry.content);
    host.setFault('local-fluid-speech-pro', { kind: '404' });
    assert.strictEqual((await host.fetch(url)).status, 404);
    host.setFault('local-fluid-speech-pro', { kind: 'drop' });
    await assert.rejects(async () => { await (await host.fetch(url)).arrayBuffer(); }, /ECONNRESET|dropped/);
  });
});

describe('fake sherpa copies the cwd-relative .data lookup (R1)', () => {
  const row = REGISTRY.get('local-fluid-speech-pro');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mvp-fake-sherpa-'));
  const dirOf = path.join(root, 'cpu', row.storeKey);
  const binDir = path.join(root, 'bin');
  fs.mkdirSync(dirOf, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  const files = row.variants[row.defaultVariant].files;
  for (const f of files) fs.writeFileSync(path.join(dirOf, f.name), contentFor(f.name, f.bytes));
  const wav = path.join(root, 'a.wav');
  fs.writeFileSync(wav, Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(40)]));
  const fake = createFakeSherpa({ registry: REGISTRY, root, binaryPath: path.join(binDir, 'x') });
  const flag = (arg) => `--${arg.replace(/^-+/, '')}=${path.join(dirOf, files.find((f) => f.arg === arg).name)}`;
  const args = [flag('--encoder'), flag('--decoder'), flag('--joiner'), flag('--tokens'), '--model-type=nemo_transducer', '--num-threads=4', wav];

  const runIn = (cwd, a = args) => new Promise((resolve) => {
    const child = fake.spawn('x', a, { cwd });
    let err = '';
    let out = '';
    child.stderr.on('data', (c) => { err += c; });
    child.stdout.on('data', (c) => { out += c; });
    child.on('close', (code) => resolve({ code, text: `${out}${err}` }));
  });

  test('cwd = the sherpa bin folder: aborts 0xC0000409 naming the missing .data file', async () => {
    const r = await runIn(binDir);
    assert.strictEqual(r.code, STACK_BUFFER_OVERRUN);
    assert.match(r.text, /file_size.*encoder-model\.int8\.onnx\.data/);
  });
  test('cwd = the model folder: loads and prints a result line', async () => {
    const r = await runIn(dirOf);
    assert.strictEqual(r.code, 0);
    assert.ok(r.text.includes(SENTINEL));
  });
  test('a transducer without --model-type, a missing file and a non-RIFF clip are refused', async () => {
    assert.notStrictEqual((await runIn(dirOf, args.filter((a) => !a.startsWith('--model-type')))).code, 0);
    assert.notStrictEqual((await runIn(dirOf, [...args.slice(0, -1), path.join(root, 'nope.wav')])).code, 0);
    fs.writeFileSync(path.join(root, 'b.wav'), 'not riff');
    assert.notStrictEqual((await runIn(dirOf, [...args.slice(0, -1), path.join(root, 'b.wav')])).code, 0);
  });
  test('crash, garbage and timeout faults', async () => {
    fake.setFault('crash');
    assert.notStrictEqual((await runIn(dirOf)).code, 0);
    fake.setFault('garbage');
    const g = await runIn(dirOf);
    assert.strictEqual(g.code, 0);
    assert.ok(!g.text.includes('{'));
    fake.setFault('timeout');
    const child = fake.spawn('x', args, { cwd: dirOf });
    const ended = new Promise((resolve) => child.on('close', (code, signal) => resolve([code, signal])));
    await new Promise((r) => setTimeout(r, 30));
    child.kill();
    assert.deepStrictEqual(await ended, [null, 'SIGTERM']);
    fake.setFault(null);
    fs.rmSync(root, { recursive: true, force: true });
  });
});
