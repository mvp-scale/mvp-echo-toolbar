/**
 * Runs the REAL inference-worker.ts under Node, with parakeet.js, the GPU, fetch
 * and ONNX Runtime replaced. `spawn()` returns a FakeWorker wired to it, so the
 * real InferenceOrchestrator can drive it.
 */
import { register } from 'node:module';
import { FakeWorker, stubBrowserStorage } from './fake-worker.mjs';

const STUB = 'export const getParakeetModel = (...a) => globalThis.__parakeet.getParakeetModel(...a);'
  + 'export const ParakeetModel = { fromUrls: (c) => globalThis.__parakeet.fromUrls(c) };';
const ORT_STUB = 'export default (globalThis.__ort ??= { env: { wasm: {} } });';
const HOOKS = `export async function resolve(s, c, next) {
  if (s === 'onnxruntime-web') return { url: 'data:text/javascript,' + encodeURIComponent(${JSON.stringify(ORT_STUB)}), shortCircuit: true };
  if (s === 'parakeet.js') return { url: 'data:text/javascript,' + encodeURIComponent(${JSON.stringify(STUB)}), shortCircuit: true };
  return next(s, c);
}`;
register(`data:text/javascript,${encodeURIComponent(HOOKS)}`);

export const STORE_URLS = {
  encoderUrl: 'http://127.0.0.1:1/SESSIONTOKEN/encoder-model.fp16.onnx',
  decoderUrl: 'http://127.0.0.1:1/SESSIONTOKEN/decoder_joint-model.int8.onnx',
  tokenizerUrl: 'http://127.0.0.1:1/SESSIONTOKEN/vocab.txt',
  filenames: { encoder: 'encoder-model.fp16.onnx', decoder: 'decoder_joint-model.int8.onnx' },
};

const deferred = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; };

/** One machine. Every field is a knob a test may replace. */
export function fakeMachine() {
  const m = {
    reads: [],
    controls: [],
    released: 0,
    losses: [],
    readFile: async () => new Response('bytes', { headers: { 'content-length': '5' } }),
    controlSession: async () => ({ release: async () => { m.released++; } }),
    createModel: async () => ({ transcribe: async () => ({ utterance_text: '' }) }),
    requestDevice: async () => {
      const loss = deferred();
      m.losses.push(loss);
      return { lost: loss.promise, destroy() {} };
    },
    /** The real ORT creates a WebGPU device when an encoder session runs on webgpu; the fake does it when this is true. */
    webgpuDevice: true,
    // every device made so far is lost (the gate's watch device, the loader's preflight device): a driver reset takes them all
    loseDevice: () => m.losses.forEach((l) => l.resolve({ reason: 'unknown', message: 'driver reset' })),
  };
  globalThis.__parakeet = {
    getParakeetModel: async () => ({ urls: { ...STORE_URLS }, filenames: STORE_URLS.filenames }),
    fromUrls: (cfg) => m.createModel(cfg),
  };
  globalThis.ort = {
    // Same wasm env the worker configured (the real parakeet.js shares one ORT with the worker).
    get env() { return { wasm: (globalThis.__ort ??= { env: { wasm: {} } }).env.wasm, webgpu: m.webgpuDevice ? { device: {} } : {} }; },
    InferenceSession: {
      create: (url, options) => { m.controls.push({ url, options }); return m.controlSession(); },
    },
  };
  globalThis.fetch = async (url) => { m.reads.push(String(url)); return m.readFile(String(url)); };
  Object.defineProperty(globalThis.navigator, 'gpu', {
    configurable: true,
    value: { requestAdapter: async () => ({
      // A realistic non-software adapter: the loader's preflight (ort-device.ts) reads info, features and limits.
      info: { vendor: 'nvidia', architecture: 'turing', description: 'test GPU' }, isFallbackAdapter: false,
      features: new Set(['shader-f16']), limits: { maxStorageBufferBindingSize: 2147483644, maxBufferSize: 2147483648 },
      requestDevice: async (d) => (d && d.requiredLimits ? { ...(await m.requestDevice()), limits: d.requiredLimits, createBuffer: () => ({}), queue: { submit() {} } } : m.requestDevice()), // lane P: keep the loss promise so a gate-made device can still be lost
    }) },
  });
  return m;
}

// TEST FLAG: the worker tests do not run the GPU load proof (it needs a canary clip and a real adapter); test/gpu-gate-q-proof.test.mjs covers the proof.
globalThis.__mvpSkipLoadProof = true;
stubBrowserStorage();
let current = null;
globalThis.self = { crossOriginIsolated: true, location: { href: 'file:///app/dist/renderer/assets/inference-worker-test.js' }, postMessage: (data) => current?.emit(data), onmessage: null };
await import('../app/renderer/app/webgpu/inference-worker.ts');

export function spawn() {
  const worker = new FakeWorker();
  worker.onPost = (data) => { current = worker; void globalThis.self.onmessage({ data }); };
  return worker;
}
