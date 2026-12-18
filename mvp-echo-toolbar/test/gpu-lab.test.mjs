// `--gpu-lab` ladder (lane R): the pure orchestrator against a stub runner. No Electron, no GPU.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const L = require('../app/main/gpu-lab.js');

const okRow = (extra = {}) => ({ ok: true, failedAt: null, loadMs: 100, wer: 0, decodeRtf: 0.1, words: 20, silenceWords: 0, deterministic: true, textHash: 'aaaa', ...extra });
const probeOk = { ok: true, adapter: { vendor: 'v', architecture: 'a', description: 'd', fallback: false }, shaderF16: true, limits: { maxStorageBufferBindingSize: 2147483644, maxBufferSize: 2147483648 }, gate: { passed: true } };

function stub(over = {}) {
  const calls = [];
  const runner = {
    calls,
    probe: async () => probeOk,
    files: async () => ({ ok: true }),
    row: async (p) => { calls.push(p); return okRow(); },
    cycles: async ({ count, fresh }) => ({ ok: true, requested: count, cycles: Array.from({ length: count }, (_, i) => ({ n: i + 1, ok: true, usedJSHeapSize: 1000 + i, rendererWorkingSetKB: 5000 + i, gpuProcessWorkingSetKB: 9000, hadDispose: true })) }),
    ...over,
  };
  return runner;
}

test('control is recorded as not run without --ort-control-dir', async () => {
  const s = await L.runLadder(stub(), {});
  assert.equal(s['2-control'].state, 'not-run');
  assert.match(s['2-control'].reason, /control not run/);
});

test('with a control dir the control runs v2 on that dir and the text is compared', async () => {
  const r = stub();
  const s = await L.runLadder(r, { ortControlDir: '/ort124' });
  assert.equal(s['2-control'].state, 'pass');
  assert.equal(r.calls[0].ortDir, '/ort124');
  assert.equal(s['3-v2-ort130'].sameTextAsControl, true);
});

test('differential: identical text passes; different text fails loudly', async () => {
  let s = await L.runLadder(stub(), {});
  assert.equal(s['4-differential'].state, 'pass'); assert.equal(s['4-differential'].identical, true);
  const r = stub({ row: async (p) => okRow({ textHash: p.limitsMode === 'default' ? 'bbbb' : 'aaaa' }) });
  s = await L.runLadder(r, {});
  assert.equal(s['4-differential'].state, 'fail');
  assert.match(s['4-differential'].error, /DIFFERENT TEXT/);
});

test('one failing row never aborts the ladder and keeps its exact error', async () => {
  const r = stub({ row: async (p) => p.rowId === 'webgpu-whistle-gpu' && p.variant === 'fp16' ? { ok: false, failedAt: 'silence', error: '2 words on 3 s of silence' } : okRow() });
  const s = await L.runLadder(r, {});
  assert.equal(s['5-rows']['whistle-fp16'].state, 'fail');
  assert.equal(s['5-rows']['whistle-fp16'].failedAt, 'silence');
  assert.equal(s['5-rows']['whistle-fp16'].error, '2 words on 3 s of silence');
  assert.equal(s['5-rows'].cohere.state, 'pass');
  assert.ok(s['6-cycles']);
});

test('a thrown or crashed row is recorded, the rest still run', async () => {
  const r = stub({ row: async (p) => { if (p.rowId === 'webgpu-cohere-nano') throw new Error('boom'); if (p.rowId === 'webgpu-fluid-speech-mini') return { ok: false, crashed: true, error: 'renderer process gone: crashed' }; return okRow(); } });
  const s = await L.runLadder(r, {});
  assert.equal(s['5-rows'].cohere.state, 'fail'); assert.match(s['5-rows'].cohere.error, /boom/);
  assert.equal(s['5-rows']['fluid-mini'].state, 'crashed');
  assert.equal(s['5-rows'].redux.state, 'pass');
});

test('rows run strictly one at a time', async () => {
  let live = 0, max = 0;
  const r = stub({ row: async () => { live++; max = Math.max(max, live); await new Promise((x) => setTimeout(x, 2)); live--; return okRow(); } });
  await L.runLadder(r, {});
  assert.equal(max, 1);
});

test('no usable adapter: every GPU step is not-run with the gate reason, nothing is loaded', async () => {
  const r = stub({ probe: async () => ({ ...probeOk, gate: { passed: false, reason: 'GPU unavailable: the only adapter is a software renderer' } }) });
  const s = await L.runLadder(r, {});
  assert.equal(r.calls.length, 0);
  assert.match(s['3-v2-ort130'].reason, /software renderer/);
  assert.equal(s['4-differential'].state, 'not-run');
  assert.equal(s['6-cycles'].state, 'not-run');
});

test('missing model files are not-run with the reason, not a failure of the GPU', async () => {
  const r = stub({ files: async (id, v) => (v === 'fp16' && id === 'webgpu-whistle-gpu' ? { ok: false, reason: '3 files missing' } : { ok: true }) });
  const s = await L.runLadder(r, {});
  assert.equal(s['5-rows']['whistle-fp16'].state, 'not-run');
  assert.match(s['5-rows']['whistle-fp16'].reason, /3 files missing/);
});

test('cycles: default count 10, growth numbers, a failing cycle ends the loop and is named', async () => {
  let s = await L.runLadder(stub(), { cycles: 10 });
  assert.equal(s['6-cycles'].completed, 10); assert.equal(s['6-cycles'].state, 'pass');
  assert.equal(s['6-cycles'].jsHeapGrowthBytes, 9);
  assert.match(s['6-cycles'].gpuMemory, /not visible/);
  const r = stub({ cycles: async ({ count }) => ({ ok: false, requested: count, cycles: [{ n: 1, ok: true }, { n: 2, ok: false, error: 'device lost' }] }) });
  s = await L.runLadder(r, { cycles: 10 });
  assert.equal(s['6-cycles'].state, 'fail'); assert.match(s['6-cycles'].error, /cycle 2 failed: device lost/);
});

test('report and table: label says software, no transcript text anywhere, schema stamped', async () => {
  const steps = await L.runLadder(stub(), {});
  const rep = L.buildReport({ steps, probeMeta: { appVersion: '3.2.4', electron: '43.4.0', ortWeb: '1.30.0', platform: 'linux', arch: 'x64' }, opts: { software: true }, startedAt: 'a', finishedAt: 'b' });
  const md = L.renderMarkdown(rep);
  assert.equal(rep.schema, 'mvp-gpu-lab/1');
  assert.match(md, /SOFTWARE ADAPTER, NOT A REAL GPU/);
  assert.match(md, /\| 5 Whistle fp16 \| pass/);
  assert.ok(!('text' in JSON.parse(JSON.stringify(steps['3-v2-ort130']))));
});

test('args', () => {
  const o = L.parseLabArgs(['--gpu-lab', '--software', '--ort-control-dir', '/x', '--cycles', '3', '--rows', 'redux,cohere']);
  assert.deepEqual([o.software, o.ortControlDir, o.cycles, o.rows, o.error], [true, '/x', 3, ['redux', 'cohere'], null]);
  assert.ok(L.parseLabArgs(['--cycles', '0']).error);
  assert.ok(L.parseLabArgs(['--bogus']).error);
});

test('--no-v2 skips steps 2-4 but still runs the rows', async () => {
  const s = await L.runLadder(stub(), { noV2: true });
  for (const k of ['2-control', '3-v2-ort130', '4-differential']) assert.equal(s[k].state, 'not-run');
  assert.equal(s['5-rows'].redux.state, 'pass');
});

test('renderer half: wer and hash helpers', async () => {
  const T = await import('../app/renderer/app/webgpu/gpu-lab.ts');
  assert.equal(T.werOf('a b c d', 'a x c d'), 0.25);
  assert.equal(T.textHash('Hello, World'), T.textHash('hello world'));
  assert.notEqual(T.textHash('hello'), T.textHash('hullo'));
});

test('check script: flags per mode, and the report check catches transcript text and a missing software label', async () => {
  const C = await import('../scripts/gpu-lab-check.mjs');
  const G = await import('../scripts/gpu-lab.mjs');
  assert.ok(G.electronFlags({ software: true, forceGpu: true }).includes('--use-webgpu-adapter=swiftshader'));
  assert.ok(G.electronFlags({ software: false, forceGpu: true }).includes('--force_high_performance_gpu'));
  assert.ok(!G.electronFlags({ software: false, forceGpu: false }).includes('--force_high_performance_gpu'));
  assert.ok(!G.electronFlags({ software: false, forceGpu: true }).some((f) => /swiftshader/.test(f)), 'a real run never selects the software adapter');
  const steps = await L.runLadder(stub(), {});
  const rep = L.buildReport({ steps, probeMeta: {}, opts: { software: true }, startedAt: 'a', finishedAt: 'b' });
  assert.deepEqual(C.checkReport(rep, 'he hoped there would be stew for dinner'), []);
  assert.ok(C.checkReport({ ...rep, software: false, label: 'real' }, 'x').some((p) => /software/.test(p)));
  const leaked = { ...rep, steps: { ...rep.steps, leak: 'he hoped there would be stew' } };
  assert.ok(C.checkReport(leaked, 'he hoped there would be stew for dinner').some((p) => /transcript/.test(p)));
});
