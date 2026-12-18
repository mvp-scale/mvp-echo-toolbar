/** verify-rows: the pure table / verdict / exit-code / evidence logic, with fakes. No Wine, no Electron (the real runs are `npm run verify-rows`). */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  RUNGS, selectRows, kindOf, rungsFromWine, rungsFromRig, epRung, rowVerdict, failsRow, exitCodeFor, formatTable, evidenceFor,
  writeRowField, rigVariant, parseArgs, buildStamp, pending,
} from '../scripts/verify-rows.mjs';

const row = (id, o = {}) => ({ id, engine: 'local', loader: 'sherpa-transducer', status: 'ready', variants: {}, ...o });
const goodWine = { loadOk: true, loadMs: 2000, dictOk: true, words: 18, wer: 0, silenceWords: 0, deterministic: true, audioSec: 6.6, dictMs: 4000 };
const goodRig = { ok: true, loadMs: 9000, words: 18, wer: 0, silenceWords: 0, deterministic: true, webgpuDeviceSet: true, eps: ['webgpu', 'wasm'], executionProviders: { encoder: 'webgpu', decoder: 'wasm' } };

test('the ladder has the six rungs in order', () => {
  assert.deepEqual([...RUNGS], ['files', 'load', 'wer', 'silence', 'determinism', 'ep']);
});

test('selectRows: ready and unproven run; unavailable and retired are listed with their reason; flags filter', () => {
  const rows = [row('a'), row('b', { status: 'unproven', engine: 'webgpu', loader: 'whistle-js' }), row('c', { status: 'unavailable', shortReason: 'too large' }),
    row('d', { status: 'retired' }), row('e', { engine: 'webgpu', loader: 'parakeet-js', status: 'unproven' }), row('f', { engine: 'remote', status: 'ready' })];
  const all = selectRows(rows);
  assert.deepEqual(all.run.map((r) => r.id), ['a', 'b', 'e']);
  assert.deepEqual(all.listed.map((l) => l.id), ['c', 'd', 'f']);
  assert.match(all.listed[0].why, /too large/);
  assert.deepEqual(selectRows(rows, { cpuOnly: true }).run.map((r) => r.id), ['a']);
  assert.deepEqual(selectRows(rows, { gpuOnly: true }).run.map((r) => r.id), ['b', 'e']);
  assert.deepEqual(selectRows(rows, { quick: true }).run.map((r) => r.id), ['a', 'b'], 'parakeet-js is slow on a software adapter');
  assert.deepEqual(selectRows(rows, { rows: ['b'] }).run.map((r) => r.id), ['b']);
});

test('kindOf: exe loaders are cpu-exe, other CPU loaders cpu-ort, webgpu is gpu', () => {
  assert.equal(kindOf(row('x', { loader: 'cactus' })), 'cpu-exe');
  assert.equal(kindOf(row('x', { loader: 'fluid-mini-ort' })), 'cpu-ort');
  assert.equal(kindOf(row('x', { engine: 'webgpu', loader: 'cohere' })), 'gpu');
});

test('a clean Wine measurement passes every rung; each failure maps to its own rung', () => {
  const ok = rungsFromWine(goodWine, row('x'));
  assert.equal(rowVerdict(ok), 'PASS');
  assert.equal(ok.ep.s, 'pass');
  assert.equal(rungsFromWine({ ...goodWine, silenceWords: 3 }, row('x')).silence.s, 'fail');
  assert.equal(rungsFromWine({ ...goodWine, deterministic: false }, row('x')).determinism.s, 'fail');
  assert.equal(rungsFromWine({ ...goodWine, wer: 0.5 }, row('x')).wer.s, 'fail');
  assert.equal(rungsFromWine({ ...goodWine, words: 0 }, row('x')).wer.s, 'fail');
  const noLoad = rungsFromWine({ loadOk: false, loadReason: 'boom' }, row('x'));
  assert.equal(noLoad.load.s, 'fail');
  assert.equal(noLoad.wer.s, 'pending');
  assert.equal(rungsFromWine({ setupReason: 'download of a.onnx failed: HTTP 404' }, row('x')).files.s, 'fail');
});

test('an ORT CPU loader must report where it ran; wasm and cpu pass, anything else fails', () => {
  const ort = row('x', { loader: 'cohere-ort' });
  assert.equal(rungsFromWine(goodWine, ort).ep.s, 'fail', 'no reported provider is a failure, not a pass');
  assert.equal(rungsFromWine({ ...goodWine, ep: 'wasm' }, ort).ep.s, 'pass');
  assert.equal(rungsFromWine({ ...goodWine, ep: 'cpu' }, ort).ep.s, 'pass');
  assert.equal(rungsFromWine({ ...goodWine, ep: 'webgpu' }, ort).ep.s, 'fail');
});

test('GPU rig: a clean result passes; a webgpu row whose encoder ran on wasm FAILS (no silent fallback)', () => {
  assert.equal(rowVerdict(rungsFromRig(goodRig)), 'PASS');
  assert.equal(epRung({ ...goodRig, webgpuDeviceSet: false }).s, 'fail');
  assert.equal(epRung({ ...goodRig, executionProviders: { encoder: 'wasm', decoder: 'wasm' } }).s, 'fail');
  assert.equal(epRung({ ...goodRig, eps: ['wasm', 'wasm'] }).s, 'fail');
  assert.equal(epRung({ ...goodRig, executionProviders: null }).s, 'pass', 'a loader that reports nothing is judged by the sessions and the device');
  assert.equal(rungsFromRig({ ok: false, err: 'timeout' }).load.s, 'fail');
  assert.equal(rungsFromRig({ ok: false, filesFailed: 'sha256 does not match', err: 'x' }).files.s, 'fail');
  assert.equal(rungsFromRig({ ...goodRig, silenceWords: 2 }).silence.s, 'fail');
});

test('exit code: any FAIL fails; PENDING fails a ready row but only warns for an unproven one', () => {
  const pass = { row: row('a'), rungs: rungsFromWine(goodWine, row('a')) };
  const fail = { row: row('b'), rungs: rungsFromWine({ ...goodWine, silenceWords: 1 }, row('b')) };
  const pendReady = { row: row('c', { status: 'ready' }), rungs: pending('loader missing') };
  const pendUnproven = { row: row('d', { status: 'unproven', engine: 'webgpu' }), rungs: pending('loader missing') };
  assert.equal(exitCodeFor([pass]), 0);
  assert.equal(exitCodeFor([pass, fail]), 1);
  assert.equal(exitCodeFor([pass, pendReady]), 1);
  assert.equal(exitCodeFor([pass, pendUnproven]), 0);
  assert.equal(failsRow(pendUnproven.row, pendUnproven.rungs), false);
});

test('the table names every row, labels software adapters and lists what was not run; it never prints transcript text', () => {
  const rows = [
    { row: row('local-fast'), rungs: rungsFromWine(goodWine, row('local-fast')) },
    { row: row('webgpu-x', { engine: 'webgpu', loader: 'whistle-js', status: 'unproven' }), rungs: rungsFromRig({ ...goodRig, silenceWords: 1 }) },
  ];
  const t = formatTable(rows, [{ id: 'local-gone', why: 'unavailable: too large' }]);
  assert.match(t, /local-fast\s+ready\s+CPU \(Wine, real exe\)/);
  assert.match(t, /GPU \(software adapter\)/);
  assert.match(t, /silence: 1 word\(s\) on silence/);
  assert.match(t, /local-gone\s+not run: unavailable: too large/);
  for (const k of RUNGS) assert.ok(t.includes(k), k);
});

test('evidenceFor: CPU runs become `evidence`, software-adapter GPU runs become `measured` (never evidence); both say verify-rows', () => {
  const ctx = { stamp: 'verify-rows-abc', date: '2026-12-17', host: 'x64 cpu', machine: 'Linux x64, Wine 9.0' };
  const cpu = evidenceFor({ row: row('a'), rungs: rungsFromWine(goodWine, row('a')), measure: { wer: 0, rtf: 0.6, loadMs: 2000, silenceWords: 0, deterministic: true } }, ctx);
  assert.equal(cpu.field, 'evidence');
  assert.equal(cpu.value.producedBy, 'verify-rows');
  assert.deepEqual(Object.keys(cpu.value.rungs), [...RUNGS]);
  const gpu = evidenceFor({ row: row('b', { engine: 'webgpu', loader: 'whistle-js' }), rungs: rungsFromRig(goodRig), measure: { wer: 0 } }, ctx);
  assert.equal(gpu.field, 'measured');
  assert.match(gpu.value.machine, /software adapter/);
});

test('writeRowField changes one row field atomically and leaves the rest alone', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vr-'));
  try {
    const p = path.join(dir, 'r.json');
    fs.writeFileSync(p, JSON.stringify({ schema: 1, models: [{ id: 'a', v: 1 }, { id: 'b', v: 2 }] }));
    writeRowField(p, 'b', 'evidence', { producedBy: 'verify-rows' });
    const d = JSON.parse(fs.readFileSync(p, 'utf8'));
    assert.deepEqual(d.models[0], { id: 'a', v: 1 });
    assert.deepEqual(d.models[1].evidence, { producedBy: 'verify-rows' });
    assert.throws(() => writeRowField(p, 'zzz', 'evidence', {}), /no row/);
    assert.deepEqual(fs.readdirSync(dir), ['r.json'], 'no temp file left behind');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('rigVariant avoids fp16 (a software adapter has no shader-f16); parseArgs; buildStamp is stable', () => {
  assert.equal(rigVariant({ defaultVariant: 'fp16', variants: { fp16: {}, fp32: {}, int8: {} } }), 'fp32');
  assert.equal(rigVariant({ defaultVariant: 'q4', variants: { q4: {} } }), 'q4');
  assert.equal(rigVariant({ defaultVariant: 'fp16', variants: { fp16: {}, int8: {} } }), 'int8');
  assert.deepEqual(parseArgs(['--rows', 'a,b', '--quick', '--write-evidence']).rows, ['a', 'b']);
  assert.ok(parseArgs(['--bogus']).error);
  assert.ok(parseArgs(['--cpu-only', '--gpu-only']).error);
  assert.equal(buildStamp(), buildStamp());
  assert.match(buildStamp(), /^verify-rows-[0-9a-f]{12}$/);
});
