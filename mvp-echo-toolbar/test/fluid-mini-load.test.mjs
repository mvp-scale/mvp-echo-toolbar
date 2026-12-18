/**
 * Fluid Mini GPU loader: the real load() from fluid-mini.ts run against a stub ORT.
 * Always runs, needs no model files and no GPU. Asserts what the shipped code asks ORT for:
 * which EP each session gets, the creation order (one at a time), and that a non-WebGPU
 * backend is refused instead of being served from WASM under the GPU row's name.
 * The real ORT-Web session on a software WebGPU adapter is test/realpath/fluid-mini.realpath.mjs.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { fluidMini, __setOrtForTest } from '../app/renderer/app/webgpu/loaders/fluid-mini.ts';
import { installFakeGpu } from './helpers/fake-gpu.mjs';
installFakeGpu(); // a non-software adapter for the stub-ORT tests; the loaders refuse without one

const KEYS = ['frontendUrl', 'encoderUrl', 'encoderDataUrl', 'decoderUrl', 'jointUrl', 'tokenizerUrl', 'configUrl', 'melFiltersUrl'];
const CFG = {
  vocab_size: 8193, blank_token_id: 8192, pad_token_id: 2, eos_token_id: 3, durations: [0, 1, 2, 3, 4],
  max_symbols_per_step: 10, decoder_layers: 2, decoder_hidden_size: 640, encoder_hidden_size: 1024,
  sampling_rate: 16000, n_fft: 512, hop_length: 160, win_length: 400, preemphasis: 0.97, num_mel_bins: 128,
  max_single_pass_seconds: 40.0, subsampling_kernel: 3, subsampling_stride: 2, subsampling_layers: 3, frontend_chunk_frames: 50,
};
const enc = (o) => new TextEncoder().encode(JSON.stringify(o));
function npy(shape, data) {
  const head = `{'descr': '<f4', 'fortran_order': False, 'shape': (${shape.join(', ')}), }`;
  const pad = 64 - ((10 + head.length + 1) % 64);
  const h = head + ' '.repeat(pad) + '\n';
  const out = new Uint8Array(10 + h.length + data.byteLength);
  out.set([0x93, 0x4e, 0x55, 0x4d, 0x50, 0x59, 1, 0, h.length & 255, h.length >> 8]);
  out.set(new TextEncoder().encode(h), 10);
  out.set(new Uint8Array(data.buffer, data.byteOffset, data.byteLength), 10 + h.length);
  return out;
}
const FILES = {
  frontendUrl: new Uint8Array([1]), encoderUrl: new Uint8Array([2]), encoderDataUrl: new Uint8Array([3]),
  decoderUrl: new Uint8Array([4]), jointUrl: new Uint8Array([5]),
  tokenizerUrl: enc({ model: { vocab: { '▁a': 5 } }, added_tokens: [], decoder: { replacement: '▁' } }),
  configUrl: enc(CFG), melFiltersUrl: npy([257, 128], new Float32Array(257 * 128)),
};
const spec = () => ({ modelId: 'webgpu-fluid-speech-mini', loader: 'fluid-mini', variant: 'fp32',
  urls: Object.fromEntries(KEYS.map((k) => [k, `http://127.0.0.1/m/${k}`])), filenames: { encoderDataUrl: 'weights-from-spec.data' }, loaderOptions: {} });

function stubOrt({ setDevice = true } = {}) {
  const log = { created: [], live: 0, maxLive: 0 };
  const ort = {
    env: { webgpu: {} },
    Tensor: class { constructor(type, data, dims) { Object.assign(this, { type, data, dims }); } },
    InferenceSession: {
      async create(bytes, opts) {
        log.live++; log.maxLive = Math.max(log.maxLive, log.live);
        await new Promise((r) => setTimeout(r, 2));
        const ep = opts.executionProviders[0].name || opts.executionProviders[0];
        log.created.push({ id: bytes[0], ep, hasDevice: !!opts.executionProviders[0].device, intraOp: opts.intraOpNumThreads, arena: opts.enableCpuMemArena, pattern: opts.enableMemPattern, graphOptimizationLevel: opts.graphOptimizationLevel, external: !!opts.externalData, externalPath: opts.externalData && opts.externalData[0].path });
        const dv = opts.executionProviders[0].device;
        if (dv && setDevice) { dv.createBuffer({}); dv.queue.submit([]); }
        log.live--;
        const big = (n) => ({ data: new Float32Array(n) });
        return { run: async (feeds) => {
          if ('input_features' in feeds) return { hidden_states: big(8 * 1024) };
          if ('hidden_states' in feeds) return { encoder_out: big(200 * 1024) };
          if ('token' in feeds) return { decoder_out: big(640), h_out: big(1280), c_out: big(1280) };
          const l = new Float32Array(8198); l[8192] = 1; l[8193] = 1; return { logits: big(0), ...{ logits: { data: l } } };
        } };
      },
    },
  };
  return { ort, log };
}
const env = (backend) => ({ backend, encoderQuant: 'fp32', loss: { wasLost: async () => false }, watchGpuDevice: async () => {},
  deviceAlive: async () => true, adopt: () => {}, onProgress: () => {} });

async function withFetch(fn) {
  const real = globalThis.fetch; const hits = [];
  globalThis.fetch = async (url) => { hits.push(String(url)); const k = String(url).split('/').pop(); return new Response(FILES[k]); };
  try { return await fn(hits); } finally { globalThis.fetch = real; __setOrtForTest(null); }
}

test('real load(): encoder and frontend ask for webgpu, decoder and joint for wasm, created one at a time, in order', async () => {
  const { ort, log } = stubOrt();
  __setOrtForTest(ort);
  const r = await withFetch(() => fluidMini.load(spec(), env('webgpu-hybrid')));
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(log.created.map((c) => [c.id, c.ep]), [[2, 'webgpu'], [1, 'webgpu'], [4, 'wasm'], [5, 'wasm']]);
  assert.equal(log.maxLive, 1, 'sessions are created one at a time');
  assert.ok(log.created.every((c) => c.graphOptimizationLevel === 'all'));
  // transcribe.py parity: GPU sessions are on the helper device; decoder+joint are CPU, one intra-op thread; no arena/pattern anywhere
  assert.deepEqual(log.created.map((c) => c.hasDevice), [true, true, false, false]);
  assert.deepEqual(log.created.slice(2).map((c) => c.intraOp), [1, 1]);
  assert.ok(log.created.every((c) => c.arena === false && c.pattern === false));
  assert.equal(log.created[0].external, true, 'the encoder carries its .data bytes');
  assert.equal(log.created[0].externalPath, 'weights-from-spec.data', 'the data file name comes from the spec, not from the loader');
  assert.deepEqual(r.model.executionProviders, { frontend: 'webgpu', encoder: 'webgpu', decoder: 'wasm', joint: 'wasm' });
  const t = await r.model.transcribe(new Float32Array(16000), 16000);
  assert.equal(t.metrics.encoderOnWebgpu, 1);
});

test('a backend that is not webgpu is refused with model-unavailable: nothing is fetched or created', async () => {
  const { ort, log } = stubOrt();
  __setOrtForTest(ort);
  const hits = []; 
  const r = await withFetch((h) => fluidMini.load(spec(), env('wasm')).then((x) => { hits.push(...h); return x; }));
  assert.deepEqual([r.ok, r.code], [false, 'model-unavailable']);
  assert.match(r.error, /^unavailable: /);
  assert.equal(log.created.length, 0);
  assert.deepEqual(hits, []);
});

test('webgpu requested but ORT set no WebGPU device: the load fails, never reports a GPU model', async () => {
  const { ort } = stubOrt({ setDevice: false });
  __setOrtForTest(ort);
  await assert.rejects(withFetch(() => fluidMini.load(spec(), env('webgpu-hybrid'))), /saw no work/);
});

test('missing files are a structured not-installed, and nothing is logged', async () => {
  const s = spec(); delete s.urls.jointUrl;
  const r = await fluidMini.load(s, env('webgpu-hybrid'));
  assert.deepEqual([r.ok, r.code], [false, 'not-installed']);
});

test('the shipped registry row builds a spec whose encoderDataUrl file name is the registry name', async () => {
  const { createRequire } = await import('node:module');
  const req = createRequire(import.meta.url);
  const reg = req('../app/stt/model-registry');
  const { buildLoadSpec } = req('../app/stt/adapters/loaders/webgpu-specs');
  const row = reg.get('webgpu-fluid-speech-mini');
  const built = buildLoadSpec(row, 'fp32', reg.filesFor(row.id, 'fp32'), (f) => `http://127.0.0.1/${f.name}`);
  assert.equal(built.ok, true, JSON.stringify(built));
  const dataFile = row.variants.fp32.files.find((f) => f.key === 'encoderDataUrl');
  assert.equal(built.spec.filenames.encoderDataUrl, dataFile.name);
});
