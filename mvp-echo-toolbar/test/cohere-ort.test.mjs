/**
 * Cohere Transcribe 2 Nano (ryusei-46 q4 ONNX, rev 6166e6d) port: pure parts always run; the
 * model run needs MVP_COHERE_CACHE (dir holding onnx/encoder_q4.onnx, onnx/decoder_q4.onnx,
 * tokenizer.json) plus an onnxruntime-node dir in MVP_ORT_NODE_DIR, and is skipped, with a reason,
 * otherwise. Never prints transcript text.
 */
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createRequire } from 'node:module';
import * as core from '../app/stt/adapters/loaders/cohere-ort.mjs';

import { ensureModel, cacheRoot } from '../scripts/lib/test-models.mjs';
import { installFakeGpu } from './helpers/fake-gpu.mjs';
installFakeGpu(); // a non-software adapter for the stub-ORT tests; the loaders refuse without one

// Registry-shaped row (the captain's `local-cohere-nano` row must carry the same files).
const COHERE_ROW = {
  id: 'local-cohere-nano', engine: 'local', storeKey: 'cohere-nano', defaultVariant: 'q4', mirror: null,
  upstream: { repo: 'ryusei-46/cohere-transcribe-2-nano-ONNX', revision: '6166e6d4a54f07f5d8a3524961d9edbc5cfc8502' },
  variants: { q4: { files: [
    { name: 'onnx/encoder_q4.onnx', key: 'encoderUrl', bytes: 240120365, sha256: '4803acde98f29d1bfc04be7771adfd31df9f0a373bc6d03a1499b2233dd4dd7a' },
    { name: 'onnx/decoder_q4.onnx', key: 'decoderUrl', bytes: 114459183, sha256: '9b299f8bfd8ec28c29074e5f312697d062760ff4f700d5cdb8157b9caf422a8b' },
    { name: 'tokenizer.json', key: 'tokenizerUrl', bytes: 1816684, sha256: 'e1d0e811976d86979b8d4320d26b52c626b45588b1d9bb39846613bdb054fee5' },
  ] } },
};
let modelDir; // filled by the first test that needs the files; FAILS (never skips) when they cannot be obtained
async function modelFiles() {
  if (modelDir) return modelDir;
  const root = cacheRoot();
  const r = await ensureModel(COHERE_ROW, { root, seedDir: process.env.MVP_COHERE_SEED || null });
  assert.ok(r.ok, `cohere model files unobtainable: ${r.reason}`);
  modelDir = path.join(root, 'cpu', 'cohere-nano');
  return modelDir;
}

test('slaney filterbank: 128 x 257, non-negative, each row a narrow triangle, rows ordered', () => {
  const f = core.melFilters();
  assert.equal(f.length, 128 * 257);
  let prevPeak = -1;
  for (let m = 0; m < 128; m++) {
    const row = f.subarray(m * 257, (m + 1) * 257);
    let peak = 0, nz = 0, sum = 0;
    for (let i = 0; i < 257; i++) { assert.ok(row[i] >= 0); if (row[i] > 0) nz++; if (row[i] > row[peak]) peak = i; sum += row[i]; }
    assert.ok(nz > 0 && nz < 40, `row ${m} width ${nz}`);
    assert.ok(sum > 0);
    assert.ok(peak >= prevPeak);
    prevPeak = peak;
  }
});

test('logMel: shape, finite, per-bin normalised (mean 0, unbiased std 1)', () => {
  const a = new Float32Array(16000 * 2);
  for (let i = 0; i < a.length; i++) a[i] = 0.3 * Math.sin(i * 0.05) + 0.1 * Math.sin(i * 0.31) + ((i * 7919) % 13) / 400;
  const { data, frames } = core.logMel(a, core.melFilters());
  assert.equal(frames, 200);
  assert.equal(data.length, 200 * 128);
  for (const v of data) assert.ok(Number.isFinite(v));
  for (const m of [0, 40, 127]) {
    let s = 0; for (let f = 0; f < frames; f++) s += data[f * 128 + m];
    assert.ok(Math.abs(s / frames) < 1e-3);
  }
});

test('logMel refuses audio shorter than two frames', () => {
  assert.throws(() => core.logMel(new Float32Array(100), core.melFilters()), /too short/);
});

test('tokenizer: prompt ids, byte fallback and special skipping', () => {
  const json = { added_tokens: [{ id: 3, content: '<|endoftext|>' }, { id: 4, content: '<|startoftranscript|>' }, { id: 5, content: '<|pnc|>' }, { id: 7, content: '<|startofcontext|>' }, { id: 62, content: '<|en|>' }, { id: 221, content: '<|verbatim|>' }],
    model: { vocab: { '▁': 13764, '▁hi': 10, '!': 11, '<0xC3>': 12, '<0xA9>': 13 } }, decoder_start: 13764 };
  const t = new core.Tokenizer(json);
  assert.deepEqual(t.prompt('en'), [13764, 7, 4, 5, 221, 62]);
  assert.equal(t.decode([4, 10, 11, 3]), 'hi!');
  assert.equal(t.decode([12, 13]), 'é');
  assert.throws(() => t.prompt('xx'), /language/);
});

test('greedy decode loop: KV cache is threaded, stops at EOS, caps the length', async () => {
  const calls = [];
  const T = class { constructor(t, d, dims) { this.type = t; this.data = d; this.dims = dims; } };
  const ort = { Tensor: T };
  const names = (p) => [0, 1, 2, 3].map((i) => `${p}_${i}`);
  const script = [50, 51, 3];
  const dec = { async run(feeds) {
    calls.push({ n: feeds.input_ids.dims[1], P: feeds.past_k_0.dims[2] });
    const step = calls.length - 1; const logits = new Float32Array(16384); logits[script[step]] = 5;
    const out = { logits: new T('float32', logits, [1, 1, 16384]) };
    const P = feeds.past_k_0.dims[2] + feeds.input_ids.dims[1];
    for (const n of names('present_k')) out[n] = new T('float32', new Float32Array(4 * P * 128), [1, 4, P, 128]);
    for (const n of names('present_v')) out[n] = new T('float32', new Float32Array(4 * P * 128), [1, 4, P, 128]);
    return out;
  } };
  const cross = {}; for (const n of [...names('cross_k'), ...names('cross_v')]) cross[n] = new T('float32', new Float32Array(8 * 5 * 128), [1, 8, 5, 128]);
  const ids = await core.greedyDecode(ort, dec, cross, [13764, 7, 4, 5, 221, 62], { maxTokens: 20, eos: 3 });
  assert.deepEqual(ids, [50, 51]);
  assert.deepEqual(calls, [{ n: 6, P: 0 }, { n: 1, P: 6 }, { n: 1, P: 7 }]);
  const capped = await core.greedyDecode(ort, { run: (f) => { calls.length = 0; return dec.run(f); } }, cross, [13764], { maxTokens: 1, eos: 3 });
  assert.equal(capped.length, 1);
});

test('isSilent: zeros and faint noise are silent, speech-level signal is not', () => {
  assert.ok(core.isSilent(new Float32Array(48000)));
  assert.ok(core.isSilent(Float32Array.from({ length: 48000 }, (_, i) => 0.001 * Math.sin(i))));
  assert.ok(!core.isSilent(Float32Array.from({ length: 48000 }, (_, i) => 0.1 * Math.sin(i * 0.1))));
});

test('plan: windows of at most 30 s, split in a quiet spot', () => {
  const a = new Float32Array(16000 * 65).fill(0.1); a.fill(0, 16000 * 27, 16000 * 27.5);
  const w = core.planWindows(a, 30);
  assert.ok(w.length >= 3); assert.ok(w.every((s) => s.length <= 16000 * 30));
  assert.equal(w.reduce((n, s) => n + s.length, 0), a.length);
  assert.ok(Math.abs(w[0].length - 16000 * 27.25) < 16000 * 0.3);
});

test('model run (ORT-Web wasm EP in Node, Linux): reference clip in WER budget, silence gives no words', async () => {
  const dir = await modelFiles();
  const mod = await import('onnxruntime-web');
  const ort = mod.default ?? mod;
  const fsx = await import('node:fs');
  const m = await core.createCohereWeb({ ort, read: (f) => new Uint8Array(fsx.readFileSync(path.join(dir, f))) });
  assert.equal((await m.transcribe(new Float32Array(48000), 16000)).text.trim(), '');
  const W = await import('../scripts/wine-check.mjs');
  const { readWav16k } = await import('../app/stt/adapters/loaders/fluid-mini-ort.mjs');
  const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const r = await m.transcribe(readWav16k(new Uint8Array(fs.readFileSync(REPO + '/test/fixtures/wine-ref/ref.wav'))), 16000);
  const w = W.wer(fs.readFileSync(REPO + '/test/fixtures/wine-ref/ref.txt', 'utf8'), r.text);
  assert.ok(w <= 0.15, `WER ${w.toFixed(3)}`);
});

test('WebGPU loader: missing files resolve not-installed, never throw; shape is a runtime loader', async () => {
  const { cohere } = await import('../app/renderer/app/webgpu/loaders/cohere.ts');
  assert.equal(cohere.name, 'cohere');
  assert.equal(cohere.runtime, true);
  const r = await cohere.load({ modelId: 'x', loader: 'cohere', urls: { encoderUrl: 'http://127.0.0.1:1/e' } }, { backend: 'webgpu-hybrid' });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'not-installed');
  assert.match(r.error, /decoderUrl/);
});

test('WebGPU loader: refuses any backend but webgpu, before touching the network or the runtime', async () => {
  const mod = await import('../app/renderer/app/webgpu/loaders/cohere.ts');
  let imported = 0; const orig = mod.deps.importOrt; mod.deps.importOrt = async () => { imported++; return {}; };
  const spec = { modelId: 'x', loader: 'cohere', urls: { encoderUrl: 'e', decoderUrl: 'd', tokenizerUrl: 't' } };
  try {
    for (const backend of ['wasm', undefined, 'cpu']) {
      const r = await mod.cohere.load(spec, { backend });
      assert.equal(r.ok, false); assert.equal(r.code, 'model-unavailable'); assert.match(r.error, /WebGPU backend/);
    }
    assert.equal(imported, 0);
  } finally { mod.deps.importOrt = orig; }
});

function fakeEnv() {
  const events = [];
  return { events, env: { backend: 'webgpu-hybrid', encoderQuant: 'fp32', loss: { wasLost: async () => false }, watchGpuDevice: async () => { events.push('watch'); }, deviceAlive: async () => true, adopt: () => events.push('adopt'), onProgress: () => {} } };
}
const realFetch = globalThis.fetch;
/** A stub session: encoder-ish and decoder-ish outputs (EOS wins at once). */
function stubRun(T) {
  return async () => {
    const o = { logits: new T('float32', Float32Array.from({ length: 16384 }, (_, i) => (i === 3 ? 9 : 0)), [1, 1, 16384]), timestamp_logprobs: new T('float32', new Float32Array(1), [1]) };
    for (let i = 0; i < 4; i++) for (const p of ['cross_k', 'cross_v', 'present_k', 'present_v']) o[`${p}_${i}`] = new T('float32', new Float32Array(0), [1, 4, 1, 128]);
    return o;
  };
}

test('WebGPU loader: real load() with a stub runtime asks for webgpu then wasm, one session at a time, reports the real EPs', async () => {
  const mod = await import('../app/renderer/app/webgpu/loaders/cohere.ts');
  const created = []; let busy = 0;
  const tokJson = { added_tokens: [{ id: 3, content: '<|endoftext|>' }, { id: 4, content: '<|startoftranscript|>' }, { id: 5, content: '<|pnc|>' }, { id: 7, content: '<|startofcontext|>' }, { id: 62, content: '<|en|>' }, { id: 221, content: '<|verbatim|>' }], model: { vocab: { '▁': 13764, '▁a': 10 } } };
  const T = class { constructor(t, d, dims) { this.type = t; this.data = d; this.dims = dims; } dispose() {} };
  const ort = { env: { webgpu: { device: {} } }, Tensor: T, InferenceSession: { async create(bytes, o) {
    assert.equal(++busy, 1, 'sessions are created one at a time'); await new Promise((r) => setTimeout(r, 5)); busy--;
    created.push({ bytes: bytes.length, eps: o.executionProviders.map((e) => e.name || e), dev: !!o.executionProviders[0].device });
    if (o.executionProviders[0].device) { o.executionProviders[0].device.createBuffer({}); o.executionProviders[0].device.queue.submit([]); }
    return { run: stubRun(T) };
  } } };
  const bytes = { e: new Uint8Array(11), d: new Uint8Array(22), t: new TextEncoder().encode(JSON.stringify(tokJson)) };
  globalThis.fetch = async (u) => { const b = bytes[u.slice(-1)]; return new Response(b, { headers: { 'content-length': String(b.length) } }); };
  const orig = mod.deps.importOrt; mod.deps.importOrt = async () => ort;
  const { env, events } = fakeEnv();
  try {
    const r = await mod.cohere.load({ modelId: 'x', loader: 'cohere', urls: { encoderUrl: 'http://x/e', decoderUrl: 'http://x/d', tokenizerUrl: 'http://x/t' } }, env);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.deepEqual(created.map((c) => c.eps), [['webgpu'], ['wasm']]);
    assert.deepEqual(created.map((c) => c.bytes), [11, 22]);
    assert.deepEqual(created.map((c) => c.dev), [true, false], 'the encoder gets the helper device, the wasm decoder none');
    assert.deepEqual(r.model.eps, { encoder: 'webgpu', decoder: 'wasm' });
    assert.ok(events.indexOf('watch') >= 0 && events.indexOf('watch') < events.indexOf('adopt'));
  } finally { mod.deps.importOrt = orig; globalThis.fetch = realFetch; }
});

test('WebGPU loader: a runtime that gave no WebGPU device fails the load (no silent wasm fallback)', async () => {
  const mod = await import('../app/renderer/app/webgpu/loaders/cohere.ts');
  const T = class { constructor(t, d, dims) { this.data = d; this.dims = dims; } dispose() {} };
  const tok = JSON.stringify({ added_tokens: [{ id: 3, content: '<|endoftext|>' }, { id: 4, content: '<|startoftranscript|>' }, { id: 5, content: '<|pnc|>' }, { id: 7, content: '<|startofcontext|>' }, { id: 62, content: '<|en|>' }, { id: 221, content: '<|verbatim|>' }], model: { vocab: { '▁': 13764 } } });
  // sessions that never touch the helper device: the load must fail at the warmup proof
  const ort = { env: { webgpu: {} }, Tensor: T, InferenceSession: { create: async () => ({ run: stubRun(T) }) } };
  globalThis.fetch = async (u) => new Response(u.endsWith('c') ? new TextEncoder().encode(tok) : new Uint8Array(4));
  const orig = mod.deps.importOrt; mod.deps.importOrt = async () => ort;
  const { env } = fakeEnv();
  try {
    await assert.rejects(() => mod.cohere.load({ modelId: 'x', loader: 'cohere', urls: { encoderUrl: 'a', decoderUrl: 'b', tokenizerUrl: 'c' } }, env), /saw no work/);
  } finally { mod.deps.importOrt = orig; globalThis.fetch = realFetch; }
});

test('WebGPU loader: decoder on webgpu only when the row asks, and then it is reported', async () => {
  const mod = await import('../app/renderer/app/webgpu/loaders/cohere.ts');
  const created = [];
  const T = class { constructor(t, d, dims) { this.data = d; this.dims = dims; } dispose() {} };
  const tok = JSON.stringify({ added_tokens: [{ id: 3, content: '<|endoftext|>' }, { id: 4, content: '<|startoftranscript|>' }, { id: 5, content: '<|pnc|>' }, { id: 7, content: '<|startofcontext|>' }, { id: 62, content: '<|en|>' }, { id: 221, content: '<|verbatim|>' }], model: { vocab: { '▁': 13764 } } });
  const ort = { env: { webgpu: { device: {} } }, Tensor: T, InferenceSession: { create: async (b, o) => { created.push(o.executionProviders[0].name || o.executionProviders[0]); if (o.executionProviders[0].device) { o.executionProviders[0].device.createBuffer({}); o.executionProviders[0].device.queue.submit([]); } return { run: stubRun(T) }; } } };
  globalThis.fetch = async (u) => new Response(u.endsWith('t') ? new TextEncoder().encode(tok) : new Uint8Array(3));
  const orig = mod.deps.importOrt; mod.deps.importOrt = async () => ort;
  const { env } = fakeEnv();
  try {
    const r = await mod.cohere.load({ modelId: 'x', loader: 'cohere', urls: { encoderUrl: 'http://x/e', decoderUrl: 'http://x/d', tokenizerUrl: 'http://x/t' }, loaderOptions: { decoderEp: 'webgpu' } }, env);
    assert.deepEqual(created, ['webgpu', 'webgpu']);
    assert.deepEqual(r.model.eps, { encoder: 'webgpu', decoder: 'webgpu' });
  } finally { mod.deps.importOrt = orig; globalThis.fetch = realFetch; }
});
