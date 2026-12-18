// Lane Q: the GPU load proof in the REAL worker (stub loaders): differential canary wiring, proof block on `ready`,
// one engine at a time, loud failures, and the explicit test flag. Plus the pure pieces of load-proof.ts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from '../testkit/worker-harness.mjs';
import { installFakeGpu } from './helpers/fake-gpu.mjs';
import { setAllowSoftwareGpu } from '../app/renderer/app/webgpu/ort-device.ts';
const { WEBGPU_LOADERS } = await import('../app/renderer/app/webgpu/loaders/index.ts');
const P = await import('../app/renderer/app/webgpu/load-proof.ts');

const REF = 'he hoped there would be stew for dinner';
const CANARY = { pcm: new Float32Array(32000).fill(0.1), rate: 16000, reference: REF };

function fakeLoader({ textFor, log }) {
  let alive = 0; let maxAlive = 0;
  return async (spec, env) => {
    alive++; maxAlive = Math.max(maxAlive, alive); log.maxAlive = maxAlive;
    const mode = spec.loaderOptions?.limitsMode ?? 'adapter-max';
    log.loads.push(`${env.backend === 'wasm' ? 'wasm' : mode}`);
    const model = {
      reset() {}, release: async () => { alive--; log.releases++; },
      transcribe: async (pcm) => ({ text: pcm.every((v) => v === 0) ? '' : textFor(env.backend === 'wasm' ? 'reference' : mode), processingTimeMs: 100 }),
    };
    env.adopt(model);
    return { ok: true, model };
  };
}
async function run(loaderName, loadImpl, { canary = CANARY, variant = 'fp32', loaderOptions = {} } = {}) {
  const restore = installFakeGpu(); setAllowSoftwareGpu(false);
  const loader = WEBGPU_LOADERS[loaderName]; const orig = loader.load; loader.load = loadImpl;
  globalThis.__mvpSkipLoadProof = false;
  try {
    const w = spawn(); const got = [];
    w.addEventListener('message', (e) => got.push(e.data));
    w.postMessage({ type: 'init', backend: 'webgpu-hybrid', encoderQuant: 'fp32', ...(canary ? { canary } : {}),
      spec: { modelId: 'm', loader: loaderName, variant, urls: {}, loaderOptions } });
    for (let i = 0; i < 40 && !got.some((m) => m.type === 'ready' || m.type === 'error'); i++) await new Promise((r) => setTimeout(r, 25));
    return got.find((m) => m.type === 'ready' || m.type === 'error');
  } finally { loader.load = orig; globalThis.__mvpSkipLoadProof = true; restore(); }
}

test('worker: Fluid Mini (device loader) runs default-limits then adapter-max, one engine at a time, and reports the proof', async () => {
  const log = { loads: [], releases: 0, maxAlive: 0 };
  const m = await run('fluid-mini', fakeLoader({ textFor: () => REF, log }));
  assert.equal(m.type, 'ready', m.message);
  assert.deepEqual(log.loads, ['default', 'adapter-max'], 'default first, production model last');
  assert.equal(log.maxAlive, 1, 'never two engines alive');
  assert.equal(log.releases, 1, 'the default-limits engine was released before the production load');
  assert.equal(m.proof.canaryWer, 0); assert.equal(m.proof.silenceWords, 0); assert.ok(m.proof.rtf > 0 && m.proof.canaryWords === 8);
  assert.equal(m.proof.differential.state, 'ran'); assert.equal(m.proof.differential.referenceRan, false);
  assert.deepEqual(m.proof.differential.runs.map((r) => r.label), ['adapter-max', 'default']);
  assert.ok(!JSON.stringify(m.proof).includes('stew'), 'no transcript text in the proof');
});

test('worker: Whistle also decodes a WASM reference (fp32), not for fp16', async () => {
  const log = { loads: [], releases: 0, maxAlive: 0 };
  const m = await run('whistle-js', fakeLoader({ textFor: () => REF, log }));
  assert.equal(m.type, 'ready', m.message);
  assert.deepEqual(log.loads, ['default', 'wasm', 'adapter-max']);
  assert.equal(m.proof.differential.referenceRan, true); assert.equal(log.maxAlive, 1);
  const log2 = { loads: [], releases: 0, maxAlive: 0 };
  const m2 = await run('whistle-js', fakeLoader({ textFor: () => REF, log: log2 }), { variant: 'fp16' });
  assert.deepEqual(log2.loads, ['default', 'adapter-max']); assert.equal(m2.proof.differential.referenceRan, false);
});

test('worker: default-limits text differing from adapter-max FAILS the load loudly and releases the model', async () => {
  const log = { loads: [], releases: 0, maxAlive: 0 };
  const m = await run('cohere', fakeLoader({ textFor: (mode) => (mode === 'default' ? 'he hoped there would be zeros' : REF), log }));
  assert.equal(m.type, 'error'); assert.match(m.message, /^differential canary: text differs/);
  assert.ok(!m.message.includes('zeros') && !m.message.includes('stew'), 'no transcript text in the error');
  assert.equal(log.releases, 2, 'both engines released');
});

test('worker: a WASM reference that disagrees fails too', async () => {
  const log = { loads: [], releases: 0, maxAlive: 0 };
  const m = await run('whistle-js', fakeLoader({ textFor: (mode) => (mode === 'reference' ? 'something else entirely now' : REF), log }));
  assert.equal(m.type, 'error'); assert.match(m.message, /differential canary: text differs/);
});

test('worker: canary WER over the bound fails; words on 1 s of silence fail', async () => {
  const log = { loads: [], releases: 0, maxAlive: 0 };
  const m = await run('fluid-mini', fakeLoader({ textFor: () => 'completely different words here', log }));
  assert.equal(m.type, 'error'); assert.match(m.message, /^load proof failed: canary WER/);
  const noisy = async (spec, env) => { const r = await fakeLoader({ textFor: () => REF, log: { loads: [] } })(spec, env); r.model.transcribe = async () => ({ text: 'a b' }); return r; };
  const m2 = await run('fluid-mini', noisy);
  assert.equal(m2.type, 'error');
});

test('worker: parakeet.js rows (v2, Redux) record differential not-possible with the reason, and still prove the canary', async () => {
  const log = { loads: [], releases: 0, maxAlive: 0 };
  const m = await run('parakeet-js', fakeLoader({ textFor: () => REF, log }));
  assert.equal(m.type, 'ready', m.message);
  assert.deepEqual(log.loads, ['adapter-max'], 'parakeet.js takes no device: one load');
  assert.equal(m.proof.differential.state, 'not-possible'); assert.match(m.proof.differential.reason, /parakeet\.js takes no device/);
  assert.equal(m.proof.canaryWer, 0);
});

test('worker: a GPU row with no canary clip and no test flag fails loudly (never a silent skip)', async () => {
  const log = { loads: [], releases: 0, maxAlive: 0 };
  const m = await run('fluid-mini', fakeLoader({ textFor: () => REF, log }), { canary: null });
  assert.equal(m.type, 'error'); assert.deepEqual(log.loads, [], 'nothing was loaded');
});

test('worker: the explicit test flag skips the proof and says so', async () => {
  const log = { loads: [], releases: 0, maxAlive: 0 };
  const restore = installFakeGpu(); const loader = WEBGPU_LOADERS['fluid-mini']; const orig = loader.load; loader.load = fakeLoader({ textFor: () => REF, log });
  try {
    globalThis.__mvpSkipLoadProof = true;
    const w = spawn(); const got = []; w.addEventListener('message', (e) => got.push(e.data));
    w.postMessage({ type: 'init', backend: 'webgpu-hybrid', encoderQuant: 'fp32', spec: { modelId: 'm', loader: 'fluid-mini', urls: {}, loaderOptions: {} } });
    for (let i = 0; i < 40 && !got.some((m) => m.type === 'ready' || m.type === 'error'); i++) await new Promise((r) => setTimeout(r, 25));
    const m = got.find((x) => x.type === 'ready' || x.type === 'error');
    assert.equal(m.type, 'ready', m.message); assert.equal(m.proof.differential.state, 'skipped'); assert.equal(m.proof.canaryWer, null);
    assert.deepEqual(log.loads, ['adapter-max']);
  } finally { loader.load = orig; restore(); }
});

test('load-proof: a wasm backend (CPU row) has no proof; the plan is what each loader declares', () => {
  const of = (name, backend = 'webgpu-hybrid') => P.proofFor(WEBGPU_LOADERS[name].loadProof, backend);
  assert.equal(of('whistle-js', 'wasm'), null);
  assert.deepEqual(of('whistle-js'), { kind: 'differential', wasmReference: true });
  assert.deepEqual([of('fluid-mini').kind, of('cohere').kind], ['differential', 'differential']);
  assert.match(of('parakeet-js').why, /parakeet\.js takes no device/);
  assert.equal(of('earshot'), null);
});
