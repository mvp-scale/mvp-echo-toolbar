/**
 * The REAL load() of whistle-js.ts, with a stub ONNX Runtime (no GPU needed, runs everywhere).
 * Asserts: the execution-provider arrays, which encoder graph file is chosen, sessions are
 * created one at a time, the real EP is returned, and a GPU row that ends on wasm is refused.
 * Model files come from the registry row into an OS-temp cache (sha256 + size checked); a file
 * that cannot be obtained FAILS the test, it never skips. Never prints transcript text.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { whistleFiles, registryRow } from '../_review/full-scan/probes/whistle-gpu/fetch-models.mjs';
import * as W from '../app/renderer/app/webgpu/loaders/whistle-js.ts';
import { installFakeGpu } from './helpers/fake-gpu.mjs';
installFakeGpu(); // a non-software adapter for the stub-ORT tests; the loaders refuse without one

const require = createRequire(import.meta.url);
globalThis.self ??= globalThis; // the loader runs in a worker; node has no self
const { loadWithSpec } = await import('../app/renderer/app/webgpu/loaders/index.ts');

test('registry row: every file name is a path that exists upstream (graphs live under onnx/)', () => {
  const row = registryRow();
  for (const v of Object.values(row.variants)) {
    for (const f of v.files) {
      const ok = f.name === 'whistle.pack' || f.name.startsWith('onnx/');
      assert.ok(ok, `${f.name}: the HF repo at the pinned revision serves graphs as onnx/<name> (a bare name is a 404)`);
    }
  }
});

function serve(map) {
  const srv = http.createServer((req, res) => {
    const p = map[decodeURIComponent(req.url.slice(1))];
    if (!p) { res.writeHead(404); return res.end(); }
    const st = fs.statSync(p);
    res.writeHead(200, { 'Content-Length': st.size });
    fs.createReadStream(p).pipe(res);
  });
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv)));
}

function stubOrt({ withDevice, calls }) {
  let live = 0;
  const T = class { constructor(type, data, dims) { Object.assign(this, { type, data, dims, location: 'cpu' }); } };
  const logits = new Float32Array(8199); logits[1] = 10; // EOS: every decode ends at once
  const sess = (name) => ({
    run: async () => (name === 'enc'
      ? { cross_k: new T('float32', new Float32Array(8 * 8 * 5 * 48), [8, 8, 5, 48]), cross_v: new T('float32', new Float32Array(8 * 8 * 5 * 64), [8, 8, 5, 64]) }
      : { logits: new T('float32', logits, [8199]), prev_out: new T('float32', new Float32Array(8 * 2 * 608), [8, 2, 608]),
          present_k: new T('float32', new Float32Array(0), [8, 2, 1, 48]), present_v: new T('float32', new Float32Array(0), [8, 2, 1, 64]),
          xattn: new T('float32', new Float32Array(0), [1]) }),
  });
  const ort = {
    env: { wasm: {}, webgpu: {} },
    Tensor: T,
    InferenceSession: {
      create: async (bytes, o) => {
        live++; calls.maxLive = Math.max(calls.maxLive, live);
        await new Promise((r) => setTimeout(r, 5));
        calls.eps.push(o.executionProviders.map((e) => e.name || e).join('+'));
        calls.devices.push(o.executionProviders.map((e) => e.device).filter(Boolean).length);
        calls.graphs.push(bytes.length);
        calls.external.push((o.externalData || []).map((e) => e.path));
        const dv = o.executionProviders[0].device;
        if (dv && withDevice) { dv.createBuffer({}); dv.queue.submit([]); } // the session did GPU work on the helper device
        live--;
        return sess(calls.eps.length === 1 ? 'enc' : 'dec');
      },
    },
  };
  return ort;
}

const envFor = (backend, quant = 'fp32') => ({
  backend, encoderQuant: quant, loss: { wasLost: async () => false }, watchGpuDevice: async () => {}, deviceAlive: async () => true,
  adopt: () => {}, onProgress: () => {},
});

async function specFor(variant, srvHolder) {
  const { files } = await whistleFiles(variant);
  const srv = await serve({ pack: files.packUrl, enc: files.encoderUrl, dec: files.decoderUrl });
  srvHolder.srv = srv;
  const base = `http://127.0.0.1:${srv.address().port}/`;
  return { modelId: 'webgpu-whistle-gpu', loader: 'whistle-js', variant, urls: { packUrl: base + 'pack', encoderUrl: base + 'enc', decoderUrl: base + 'dec' } };
}

test('GPU fp32: encoder webgpu, decoder wasm, one session at a time, real EPs returned', async () => {
  const h = {}; const calls = { eps: [], devices: [], graphs: [], external: [], maxLive: 0 };
  try {
    const spec = await specFor('fp32', h);
    W.__setOrtForTest(stubOrt({ withDevice: true, calls }));
    const r = await W.whistleJs.load(spec, envFor('webgpu-hybrid'));
    assert.equal(r.ok, true, r.error);
    assert.deepEqual(calls.eps, ['webgpu', 'wasm']);
    assert.equal(calls.maxLive, 1, 'sessions are created one at a time');
    assert.deepEqual(calls.devices, [1, 0], 'the encoder session is handed the helper-made device; the wasm decoder none');
    assert.deepEqual(calls.external.map((x) => x[0]), ['encoder.onnx.data', 'decoder.onnx.data'], 'fp32 encoder weights');
    assert.deepEqual(r.model.executionProviders, { encoder: 'webgpu', decoder: 'wasm' });
    assert.equal(r.model.encoderPrecision, 'fp32');
  } finally { W.__setOrtForTest(null); h.srv?.close(); }
});

test('GPU row whose encoder ended on wasm (no WebGPU device) is refused, never served', async () => {
  const h = {}; const calls = { eps: [], devices: [], graphs: [], external: [], maxLive: 0 };
  try {
    const spec = await specFor('fp32', h);
    W.__setOrtForTest(stubOrt({ withDevice: false, calls }));
    const r = await W.whistleJs.load(spec, envFor('webgpu-hybrid')).catch((e) => ({ threw: e }));
    const msg = r.error || (r.threw && r.threw.message) || '';
    assert.ok(r.ok === false || r.threw, 'must not succeed');
    assert.match(msg, /saw no work|no work/i);
  } finally { W.__setOrtForTest(null); h.srv?.close(); }
});

test('wasm backend (explicit): both sessions on wasm, EPs say so', async () => {
  const h = {}; const calls = { eps: [], devices: [], graphs: [], external: [], maxLive: 0 };
  try {
    const spec = await specFor('fp32', h);
    W.__setOrtForTest(stubOrt({ withDevice: false, calls }));
    const r = await W.whistleJs.load(spec, envFor('wasm'));
    assert.equal(r.ok, true, r.error);
    assert.deepEqual(calls.eps, ['wasm', 'wasm']);
    assert.deepEqual(r.model.executionProviders, { encoder: 'wasm', decoder: 'wasm' });
  } finally { W.__setOrtForTest(null); h.srv?.close(); }
});

test('a speechGate spec loaded through the loader table: non-speech is not decoded, speech is', async () => {
  const h = {}; const calls = { eps: [], devices: [], graphs: [], external: [], maxLive: 0 };
  try {
    const spec = { ...(await specFor('fp32', h)), speechGate: true };
    W.__setOrtForTest(stubOrt({ withDevice: true, calls }));
    const r = await loadWithSpec(spec, envFor('webgpu-hybrid'));
    assert.equal(r.ok, true, r.error);
    const hiss = new Float32Array(16000).map((_, i) => 0.004 * Math.sin(i / 3)); // above whistle's own silence floor
    assert.equal((await r.model.transcribe(hiss, 16000)).metrics.noSpeech, 1);
    const loud = new Float32Array(16000).map((_, i) => 0.2 * Math.sin(i / 3));
    assert.equal((await r.model.transcribe(loud, 16000)).metrics.noSpeech, undefined);
  } finally { W.__setOrtForTest(null); h.srv?.close(); }
});

test('fp16 asked on a machine without shader-f16: structured refusal, nothing fetched or created', async () => {
  const calls = { eps: [], devices: [], graphs: [], external: [], maxLive: 0 };
  const restore = installFakeGpu({ f16: false });
  try {
    W.__setOrtForTest(stubOrt({ withDevice: true, calls }));
    const r = await W.whistleJs.load({ modelId: 'x', loader: 'whistle-js', variant: 'fp16', urls: { packUrl: 'a', encoderUrl: 'b', decoderUrl: 'c' } }, envFor('webgpu-hybrid', 'fp16'));
    assert.equal(r.ok, false);
    assert.equal(r.code, 'model-unavailable');
    assert.deepEqual(calls.eps, []);
  } finally { restore(); installFakeGpu(); W.__setOrtForTest(null); }
});
