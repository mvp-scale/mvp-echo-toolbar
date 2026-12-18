/**
 * MM3 fix (Q3 items 1-2): the parakeet.js loader refuses to serve a GPU row from WASM and
 * refuses a CDN wasm folder. Stubs stand in for parakeet.js and ORT; the real
 * loadParakeet() code (EP check, CDN check, phase tagging) runs. Not a GPU run.
 */
import { register } from 'node:module';
import { test, describe } from 'node:test';
import assert from 'node:assert';

const ORT_STUB = 'export default (globalThis.__ort ??= { env: { wasm: {} } });';
register(`data:text/javascript,${encodeURIComponent(`export async function resolve(s, c, next) {
  if (s === 'onnxruntime-web') return { url: 'data:text/javascript,' + encodeURIComponent(${JSON.stringify(ORT_STUB)}), shortCircuit: true };
  return next(s, c);
}`)}`);

const { loadParakeet, encoderProviders } = await import('../app/renderer/app/webgpu/loaders/parakeet-js.ts');
const { createDeviceLossWatch, LoadError } = await import('../app/renderer/app/webgpu/failure-kind.ts');

const quiet = async (fn) => {
  const { error, warn, log } = console;
  Object.assign(console, { error() {}, warn() {}, log() {} });
  try { return await fn(); } finally { Object.assign(console, { error, warn, log }); }
};

const URLS = { encoderUrl: 'http://127.0.0.1:1/e.onnx', decoderUrl: 'http://127.0.0.1:1/d.onnx', tokenizerUrl: 'http://127.0.0.1:1/v.txt' };
const spec = () => ({ modelId: 'row-x', loader: 'parakeet-js', variant: 'fp32', urls: { ...URLS }, filenames: { encoder: 'e.onnx', decoder: 'd.onnx' }, loaderOptions: {} });
const env = (backend) => ({
  backend, encoderQuant: 'fp32', loss: createDeviceLossWatch(),
  watchGpuDevice: async () => {}, deviceAlive: async () => true, adopt: () => {}, onProgress: () => {},
});

function deps({ device = true, wasmPaths = 'file:///app/assets/ort/', hasWebGpu = true } = {}) {
  const calls = { fromUrls: 0 };
  const ort = { env: { wasm: { wasmPaths }, webgpu: device ? { device: {} } : {} } };
  return {
    calls,
    deps: {
      ParakeetModelClass: {
        fromUrls: async () => { calls.fromUrls++; return { transcribe: async () => ({ utterance_text: 'hello', metrics: {} }) }; },
      },
      getParakeetModel: async () => { throw new Error('the debug hub must not be reached'); },
      getOrt: () => ort,
      hasWebGpu: () => hasWebGpu,
    },
  };
}

describe('parakeet.js loader: no silent fallback, no CDN', () => {
  test('WebGPU row, WebGPU device exists: loads, reports the real providers, metrics say so', async () => {
    const { deps: d } = deps();
    const r = await quiet(() => loadParakeet(spec(), env('webgpu-hybrid'), d));
    assert.strictEqual(r.ok, true);
    assert.deepStrictEqual(r.model.eps, { encoder: 'webgpu', decoder: 'wasm' });
    const t = await r.model.transcribe(new Float32Array(16000), 16000);
    assert.strictEqual(t.metrics.encoderOnWebGpu, 1);
  });

  test('WebGPU row that ended on WASM (no device was created): the load FAILS, session-create phase', async () => {
    const { deps: d } = deps({ device: false });
    const err = await quiet(() => loadParakeet(spec(), env('webgpu-hybrid'), d)).catch((e) => e);
    assert.ok(err instanceof LoadError, String(err));
    assert.strictEqual(err.phase, 'session-create');
    assert.match(err.message, /refusing to serve a GPU row from the CPU/);
  });

  test('a browser with no WebGPU: refused before any session is created', async () => {
    const { deps: d, calls } = deps({ hasWebGpu: false });
    const err = await quiet(() => loadParakeet(spec(), env('webgpu-hybrid'), d)).catch((e) => e);
    assert.ok(err instanceof LoadError);
    assert.match(err.message, /no WebGPU/);
    assert.strictEqual(calls.fromUrls, 0);
  });

  test('the explicit wasm backend is the only way onto WASM, and it says so', async () => {
    const { deps: d } = deps({ device: false, hasWebGpu: false });
    const r = await quiet(() => loadParakeet(spec(), env('wasm'), d));
    assert.strictEqual(r.ok, true);
    assert.deepStrictEqual(r.model.eps, { encoder: 'wasm', decoder: 'wasm' });
    const t = await r.model.transcribe(new Float32Array(16000), 16000);
    assert.strictEqual(t.metrics.encoderOnWebGpu, 0);
  });

  test('parakeet.js left the jsdelivr wasm folder in place: the load FAILS', async () => {
    const { deps: d } = deps({ wasmPaths: 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.24.1/dist/' });
    const err = await quiet(() => loadParakeet(spec(), env('webgpu-hybrid'), d)).catch((e) => e);
    assert.ok(err instanceof Error);
    assert.match(err.message, /jsdelivr/);
  });

  test('encoderProviders: the check itself', () => {
    assert.deepStrictEqual(encoderProviders('webgpu-hybrid', { env: { webgpu: { device: {} } } }), { encoder: 'webgpu', decoder: 'wasm' });
    assert.throws(() => encoderProviders('webgpu-hybrid', { env: { webgpu: {} } }), LoadError);
    assert.throws(() => encoderProviders('webgpu-hybrid', null), LoadError);
    assert.deepStrictEqual(encoderProviders('wasm', null), { encoder: 'wasm', decoder: 'wasm' });
  });
});
