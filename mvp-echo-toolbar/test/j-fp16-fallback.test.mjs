/** Drift audit 6 — fp16 that cannot create a session must still reach fp32, and nothing else may. */
import { test, describe } from 'node:test';
import assert from 'node:assert';
import { spawn, fakeMachine, STORE_URLS } from '../testkit/worker-harness.mjs';

const { InferenceOrchestrator } = await import('../app/renderer/app/webgpu/inference-orchestrator.ts');
const { describeFailure } = await import('../app/renderer/app/webgpu/failure-kind.ts');
const { createFp16Verdict } = await import('../app/renderer/app/webgpu/fp16-verdict.ts');
const { probeBackend } = await import('../app/renderer/app/webgpu/backend-probe.ts');
const { proveSessionInputs } = await import('../app/renderer/app/webgpu/session-proof.ts').catch(() => ({}));

const quiet = async (fn) => {
  const { error, warn, log, info } = console;
  Object.assign(console, { error() {}, warn() {}, log() {}, info() {} });
  try { return await fn(); } finally { Object.assign(console, { error, warn, log, info }); }
};

/** One load through the real orchestrator and the real worker. */
async function load({ quant = 'fp16', urls = STORE_URLS } = {}) {
  const orch = new InferenceOrchestrator(spawn);
  try {
    await orch.initialize('webgpu-hybrid', undefined, quant, urls ?? undefined);
    return null;
  } catch (error) {
    return describeFailure(error);
  } finally {
    orch.dispose();
  }
}

/** A real worker is terminated on loss; the simulated one runs on, so let it end. */
const outlive = () => new Promise((r) => setTimeout(r, 1200));

const sessionFails = (m, message = 'could not create session') => {
  m.createModel = async () => { throw new Error(message); };
};

describe('fp16 failing at session creation', () => {
  for (const [source, urls] of [['the model store', STORE_URLS], ['the hub cache', null]]) {
    test(`twice from ${source}, with bytes, runtime and GPU all there, falls back to fp32`, () => quiet(async () => {
      const m = fakeMachine();
      sessionFails(m);
      const verdict = createFp16Verdict();
      const probe = () => probeBackend(navigator.gpu, { fp16Broken: verdict.isBroken() });

      const first = await load({ urls });
      assert.deepStrictEqual([first.phase, first.kind], ['session-create', 'capability']);
      assert.strictEqual(verdict.noteFailure('fp16', first.kind), false, 'one failure is not a verdict');
      assert.strictEqual((await probe()).encoderQuant, 'fp16');

      assert.strictEqual(verdict.noteFailure('fp16', (await load({ urls })).kind), true);
      assert.strictEqual((await probe()).encoderQuant, 'fp32');
      assert.strictEqual(createFp16Verdict().isBroken(), false, 'the verdict does not outlive the session');
    }));
  }

  test('the proof reads every model file, runs the decoder on wasm and releases it', () => quiet(async () => {
    const m = fakeMachine();
    sessionFails(m);
    await load();
    assert.deepStrictEqual(m.reads.sort(),
      [STORE_URLS.encoderUrl, STORE_URLS.decoderUrl, STORE_URLS.tokenizerUrl].sort());
    assert.deepStrictEqual(m.controls, [{ url: STORE_URLS.decoderUrl, options: { executionProviders: ['wasm'] } }]);
    assert.strictEqual(m.released, 1);
  }));

  const blockers = {
    'offline: the runtime never loaded': (m) => {
      m.controlSession = async () => { throw new Error("previous call to 'initWasm()' failed."); };
    },
    'ONNX Runtime was never even imported': () => { delete globalThis.ort; },
    'transport: a model file cannot be fetched': (m) => {
      m.readFile = async () => { throw new TypeError('Failed to fetch'); };
    },
    'a model file answers with an error status': (m) => { m.readFile = async () => new Response('no', { status: 503 }); },
    'a model file arrives short': (m) => {
      m.readFile = async () => new Response('byt', { headers: { 'content-length': '5' } });
    },
    'a model file arrives empty': (m) => { m.readFile = async () => new Response(''); },
    'only the tokenizer is unreachable': (m) => {
      m.readFile = async (url) => new Response(url.endsWith('vocab.txt') ? '' : 'bytes');
    },
    'no GPU device could be obtained': (m) => { m.requestDevice = async () => { throw new Error('no device'); }; },
  };
  for (const [name, arrange] of Object.entries(blockers)) {
    test(`${name} -> never capability`, () => quiet(async () => {
      const m = fakeMachine();
      sessionFails(m, 'shader-f16 is not supported');
      arrange(m);
      const failure = await load();
      assert.deepStrictEqual([failure.phase, failure.kind], ['session-create', 'unknown']);
    }));
  }

  test('device loss during session creation -> never capability', () => quiet(async () => {
    const m = fakeMachine();
    m.createModel = async () => { m.loseDevice(); throw new Error('device lost'); };
    assert.strictEqual((await load()).kind, 'unknown');
    await outlive();
  }));

  test('device loss while the proof is running -> never capability', () => quiet(async () => {
    const m = fakeMachine();
    sessionFails(m);
    m.controlSession = async () => { m.loseDevice(); return {}; };
    assert.strictEqual((await load()).kind, 'unknown');
    await outlive();
  }));

  test("the worker's own reply says 'device' for a loss during session creation", () => quiet(async () => {
    const m = fakeMachine();
    m.createModel = async () => { m.loseDevice(); throw new Error('device lost'); };
    const worker = spawn();
    const replies = [];
    worker.addEventListener('message', (e) => replies.push(e.data));
    worker.postMessage({ type: 'init', backend: 'webgpu-hybrid', encoderQuant: 'fp16', urls: STORE_URLS });
    await outlive();
    const error = replies.find((r) => r.type === 'error');
    assert.deepStrictEqual([error.phase, error.bytesVerified, m.controls.length], ['device', false, 0]);
  }));

  test('fp32 failures are not probed (it would re-read 2.4GB for nothing)', () => quiet(async () => {
    const m = fakeMachine();
    sessionFails(m);
    assert.strictEqual((await load({ quant: 'fp32' })).kind, 'unknown');
    assert.deepStrictEqual([m.reads.length, m.controls.length], [0, 0]);
  }));

  test('a hung proof times out as no proof', () => quiet(async () => {
    fakeMachine();
    const proven = await proveSessionInputs({
      urls: STORE_URLS, ort: globalThis.ort, deviceAlive: async () => true,
      fetchImpl: () => new Promise(() => {}), deadlineMs: 20,
    });
    assert.strictEqual(proven, false);
  }));
});
