// Lane Q: every GPU loader goes through ort-device.ts: no adapter and software adapters are refused loudly,
// adapter-max vs default limits reach requestDevice, and no loader creates a session before the device exists.
import test from 'node:test';
import assert from 'node:assert/strict';
import { installFakeGpu, fakeGpu } from './helpers/fake-gpu.mjs';
import { setAllowSoftwareGpu } from '../app/renderer/app/webgpu/ort-device.ts';
const C = await import('../app/renderer/app/webgpu/loaders/cohere.ts');
const F = await import('../app/renderer/app/webgpu/loaders/fluid-mini.ts');
const W = await import('../app/renderer/app/webgpu/loaders/whistle-js.ts');
const P = await import('../app/renderer/app/webgpu/loaders/parakeet-js.ts');

const env = (backend = 'webgpu-hybrid') => ({ backend, encoderQuant: 'fp32', loss: { wasLost: async () => false }, watchGpuDevice: async () => {}, deviceAlive: async () => true, adopt: () => {}, onProgress: () => {} });
const fluidSpec = () => ({ modelId: 'f', loader: 'fluid-mini', urls: Object.fromEntries(['frontendUrl', 'encoderUrl', 'encoderDataUrl', 'decoderUrl', 'jointUrl', 'tokenizerUrl', 'configUrl', 'melFiltersUrl'].map((k) => [k, 'http://127.0.0.1:1/' + k])), filenames: { encoderDataUrl: 'x.data' } });
const cohereSpec = (o = {}) => ({ modelId: 'c', loader: 'cohere', urls: { encoderUrl: 'http://127.0.0.1:1/e', decoderUrl: 'http://127.0.0.1:1/d', tokenizerUrl: 'http://127.0.0.1:1/t' }, ...o });

function neverOrt(created) { return { env: { webgpu: {} }, InferenceSession: { create: async () => { created.push(1); throw new Error('must not be reached'); } } }; }
async function withGpu(opts, fn) {
  const restore = installFakeGpu(opts); const realFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(new Uint8Array(4));
  try { return await fn(); } finally { restore(); globalThis.fetch = realFetch; setAllowSoftwareGpu(false); }
}

for (const [name, run] of [
  ['cohere', async (created) => { const orig = C.deps.importOrt; C.deps.importOrt = async () => neverOrt(created); try { return await C.cohere.load(cohereSpec(), env()); } finally { C.deps.importOrt = orig; } }],
  ['fluid-mini', async (created) => { F.__setOrtForTest(neverOrt(created)); try { return await F.fluidMini.load(fluidSpec(), env()); } finally { F.__setOrtForTest(null); } }],
]) {
  test(`${name}: no adapter is refused loudly before any session`, async () => {
    const created = [];
    await withGpu({ noAdapter: true }, async () => { await assert.rejects(run(created), /GPU unavailable: no WebGPU adapter/); });
    assert.equal(created.length, 0);
  });
  test(`${name}: a software adapter is refused unless the test flag is on`, async () => {
    const created = [];
    await withGpu({ software: true }, async () => { await assert.rejects(run(created), /GPU unavailable: the only adapter is a software renderer/); });
    assert.equal(created.length, 0);
    await withGpu({ software: true }, async () => {
      setAllowSoftwareGpu(true);
      await assert.rejects(run(created), /must not be reached|session/, 'with the flag on the loader proceeds to session creation');
    });
    assert.equal(created.length > 0, true);
  });
}

test('whistle: no adapter / software adapter come back as a structured model-unavailable naming the reason', async () => {
  const spec = { modelId: 'w', loader: 'whistle-js', variant: 'fp32', urls: { packUrl: 'a', encoderUrl: 'b', decoderUrl: 'c' } };
  await withGpu({ noAdapter: true }, async () => {
    const r = await W.whistleJs.load(spec, env());
    assert.deepEqual([r.ok, r.code], [false, 'model-unavailable']); assert.match(r.error, /no WebGPU adapter/);
  });
  await withGpu({ software: true }, async () => {
    const r = await W.whistleJs.load(spec, env());
    assert.deepEqual([r.ok, r.code], [false, 'model-unavailable']); assert.match(r.error, /software renderer/);
  });
});

test('limits: adapter-max requests the adapter limits and shader-f16; limitsMode default requests none', async () => {
  const log = [];
  const restore = (await import('./helpers/fake-gpu.mjs')).installFakeGpu({ log });
  const { acquireOrtDevice } = await import('../app/renderer/app/webgpu/ort-device.ts');
  try {
    const max = await acquireOrtDevice(); const def = await acquireOrtDevice({ limitsMode: 'default' });
    assert.equal(log[0].requiredLimits.maxStorageBufferBindingSize, 2147483644);
    assert.equal(log[0].requiredLimits.maxBufferSize, 2147483648);
    assert.deepEqual(log[0].requiredFeatures, ['shader-f16']);
    assert.equal(log[1].requiredLimits, undefined);
    assert.equal(max.grantedLimits.maxStorageBufferBindingSize, 2147483644);
    assert.equal(def.grantedLimits.maxStorageBufferBindingSize, 134217728);
  } finally { restore(); }
});

test('parakeet.js (v2, Redux): preflight refuses a software adapter before parakeet.js builds any session', async () => {
  let made = 0;
  const deps = { ParakeetModelClass: { fromUrls: async () => { made++; return {}; } }, getParakeetModel: async () => ({}), getOrt: () => ({ env: { webgpu: { device: {} } } }), hasWebGpu: () => true,
    preflightGpu: (m) => import('../app/renderer/app/webgpu/ort-device.ts').then((x) => x.acquireOrtDevice({ limitsMode: m })) };
  const spec = { modelId: 'p', loader: 'parakeet-js', urls: { encoderUrl: 'a', decoderUrl: 'b', tokenizerUrl: 'c' }, filenames: { encoder: 'e.onnx', decoder: 'd.onnx' } };
  await withGpu({ software: true }, async () => {
    await assert.rejects(P.loadParakeet(spec, env(), deps), /software renderer/);
  });
  assert.equal(made, 0);
});
