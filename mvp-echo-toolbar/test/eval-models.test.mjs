/** scripts/eval-models.mjs: metrics-only CSV, WER maths, self-test, CLI with a pluggable transcriber. */
import { test, describe } from 'node:test';
import assert from 'node:assert';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const E = await import('../scripts/eval-models.mjs');

describe('wer / normalise', () => {
  test('edit distance over words', () => {
    assert.strictEqual(E.wer(['a', 'b', 'c', 'd'], ['a', 'b', 'd']), 0.25);
    assert.strictEqual(E.wer(['a', 'b'], ['x', 'y', 'z']), 1.5);
    assert.strictEqual(E.wer(['a'], []), 1);
    assert.strictEqual(E.wer([], ['a']), null);
  });
  test('normalise drops case and punctuation but keeps apostrophes inside words', () => {
    assert.deepStrictEqual(E.normalise("Hello, World! It's fine."), ['hello', 'world', "it's", 'fine']);
  });
  test('strict WER sees case and punctuation, normalised does not', async () => {
    const { rows } = await E.runEval({
      manifest: { clips: [{ id: 'c', reference: 'Hello, world.' }] }, models: ['m'], commit: 'x',
      transcribe: async () => ({ text: 'hello world' }),
    });
    assert.strictEqual(rows[0].wer_norm, '0');
    assert.strictEqual(rows[0].wer_strict, '1');
  });
});

describe('runEval', () => {
  const manifest = { clips: [{ id: 'c1', reference: 'one two three four', durationSec: 4 }, { id: 'c2', reference: 'five six' }] };
  test('model x clip rows carry metrics, seconds, rtf and commit; no text', async () => {
    let t = 0;
    const { rows, summary } = await E.runEval({
      manifest, models: ['m1', 'm2'], commit: 'abc123', now: () => (t += 2000),
      transcribe: async ({ model, clip }) => ({ text: model === 'm1' ? clip.reference : 'one two four' }),
    });
    assert.strictEqual(rows.length, 4);
    assert.deepStrictEqual(rows.map((r) => `${r.model}/${r.clip}`), ['m1/c1', 'm1/c2', 'm2/c1', 'm2/c2']);
    const r = rows[0];
    assert.deepStrictEqual({ w: r.wer_norm, s: r.seconds, rtf: r.rtf, c: r.commit, n: r.ref_words }, { w: '0', s: '2', rtf: '0.5', c: 'abc123', n: 4 });
    assert.strictEqual(rows[2].wer_norm, '0.25');
    const csv = E.toCsv(rows);
    for (const w of ['one', 'two', 'five', 'six']) assert.ok(!csv.includes(w), `CSV must not contain reference word ${w}`);
    assert.strictEqual(summary.find((s) => s.model === 'm1').mean_wer_norm, 0);
  });
  test('a throwing or malformed transcriber is an error row and its message is never kept', async () => {
    const { rows } = await E.runEval({
      manifest, models: ['m'], commit: 'x',
      transcribe: async ({ clip }) => { if (clip.id === 'c1') throw new Error('SECRET dictated words'); return { nope: 1 }; },
    });
    assert.deepStrictEqual(rows.map((r) => r.status), ['error', 'error']);
    assert.ok(!E.toCsv(rows).includes('SECRET'));
  });
});

describe('self-test and CLI', () => {
  const run = async (argv) => { const s = { out: '', err: '' }; const code = await E.main(argv, { out: (x) => { s.out += x; }, err: (x) => { s.err += x; } }); return { code, ...s }; };

  test('--self-test passes with the fake transcriber', async () => {
    const r = await run(['--self-test']);
    assert.strictEqual(r.code, 0, r.err);
    assert.match(r.out, /self-test ok/);
  });

  test('CLI loads a manifest and transcriber module, writes the CSV, leaks no text to CSV/stdout/stderr', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ev-'));
    try {
      writeFileSync(join(dir, 'ref.txt'), 'purple elephant dances');
      writeFileSync(join(dir, 'm.json'), JSON.stringify({ clips: [
        { id: 'clip1', audio: 'a.wav', reference: 'golden retriever barks' },
        { id: 'clip2', audio: 'b.wav', referenceFile: 'ref.txt', durationSec: 3 },
      ] }));
      writeFileSync(join(dir, 't.mjs'), `export default async ({ clip }) => ({ text: clip.reference + ' extra' });`);
      const csvPath = join(dir, 'out.csv');
      const r = await run(['--manifest', join(dir, 'm.json'), '--transcriber', join(dir, 't.mjs'), '--models', 'modelA,modelB', '--out', csvPath, '--commit', 'deadbeef']);
      assert.strictEqual(r.code, 0, r.err);
      const csv = readFileSync(csvPath, 'utf8');
      const lines = csv.trim().split('\n');
      assert.strictEqual(lines[0], E.CSV_HEADER.join(','));
      assert.strictEqual(lines.length, 5);
      assert.ok(lines[1].endsWith(',deadbeef'));
      for (const blob of [csv, r.out, r.err]) for (const w of ['golden', 'retriever', 'purple', 'elephant', 'extra']) assert.ok(!blob.includes(w), `leaked ${w}`);
      assert.match(r.err, /modelA \| 2 \| 0/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test('bad ids, missing args and a non-function transcriber are refused', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ev-'));
    try {
      writeFileSync(join(dir, 'm.json'), JSON.stringify({ clips: [{ id: 'ok', reference: 'x' }] }));
      writeFileSync(join(dir, 't.mjs'), 'export const notDefault = 1;');
      assert.strictEqual((await run([])).code, 2);
      assert.strictEqual((await run(['--manifest', join(dir, 'm.json'), '--transcriber', join(dir, 't.mjs'), '--models', 'bad,id'])).code, 2);
      assert.strictEqual((await run(['--manifest', join(dir, 'm.json'), '--transcriber', join(dir, 't.mjs'), '--models', 'fine'])).code, 2);
      assert.strictEqual((await run(['--bogus'])).code, 2);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
