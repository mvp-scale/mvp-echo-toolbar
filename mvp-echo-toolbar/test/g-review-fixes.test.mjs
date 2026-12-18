/** Behaviour tests for the adversarial-review findings (renderer and model store). */
import { test, describe } from 'node:test';
import assert from 'node:assert';
import { register, createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FakeWorker, stubBrowserStorage } from '../testkit/fake-worker.mjs';

// The REAL inference worker, with only parakeet.js replaced.
const parakeetStub = 'data:text/javascript,' + encodeURIComponent(
  'export const getParakeetModel = (...a) => globalThis.__parakeet.getParakeetModel(...a);' +
  'export const ParakeetModel = { fromUrls: (...a) => globalThis.__parakeet.fromUrls(...a) };');
register('data:text/javascript,' + encodeURIComponent(
  'export async function resolve(s, c, n) {' +
  `  if (s === "parakeet.js") return { url: ${JSON.stringify(parakeetStub)}, shortCircuit: true };` +
  '  return n(s, c); }'));

const store = stubBrowserStorage();
const posted = [];
// A file:// worker location (the loud ORT-path check needs one) and, per GPU test, the WebGPU device ORT would create.
globalThis.__mvpSkipLoadProof = true; // TEST FLAG: these worker tests do not run the GPU load proof (test/gpu-gate-q-proof.test.mjs does)
globalThis.self = { location: { href: 'file:///app/dist/renderer/assets/inference-worker-test.js' }, postMessage: (m) => posted.push(m) };
await import('../app/renderer/app/webgpu/inference-worker.ts');
const { InferenceOrchestrator } = await import('../app/renderer/app/webgpu/inference-orchestrator.ts');
const failureKind = await import('../app/renderer/app/webgpu/failure-kind.ts');
const { createFp16Verdict } = await import('../app/renderer/app/webgpu/fp16-verdict.ts');
const { commitModelCache, prepareModelCache } = await import('../app/renderer/app/webgpu/model-cache.ts');
const signals = await import('../app/renderer/app/state-signal.ts');
const { AudioCapture, captureRecoveryOptedIn } = await import('../app/renderer/app/audio/AudioCapture.ts');
const { MANIFEST, pruneAfterLoad } = createRequire(import.meta.url)('../app/main/model-store.js');

const settle = async () => { for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r)); };
const capture = async (fn) => {
  const original = { ...console };
  const lines = [];
  for (const k of ['error', 'warn', 'log', 'info']) console[k] = (...a) => lines.push(a.map(String).join(' '));
  try { await fn(lines); } finally { Object.assign(console, original); }
  return lines;
};

const TOKEN = 'deadbeefdeadbeefdeadbeefdeadbeef';
const URLS = {
  encoderUrl: `http://127.0.0.1:49152/${TOKEN}/e.onnx`,
  decoderUrl: `http://127.0.0.1:49152/${TOKEN}/d.onnx`,
  tokenizerUrl: `http://127.0.0.1:49152/${TOKEN}/v.txt`,
};

/** A GPU whose watch device can be lost on demand. */
function fakeGpu() {
  let lose;
  const device = { lost: new Promise((r) => { lose = r; }), destroy() {}, createBuffer: () => ({}), queue: { submit() {} }, limits: { maxStorageBufferBindingSize: 2147483644, maxBufferSize: 2147483648 } };
  Object.defineProperty(globalThis.navigator, 'gpu', {
    configurable: true,
    value: { requestAdapter: async () => ({
      info: { vendor: 'nvidia', architecture: 'turing', description: 'test GPU' }, isFallbackAdapter: false,
      features: new Set(['shader-f16']), limits: { maxStorageBufferBindingSize: 2147483644, maxBufferSize: 2147483648 },
      requestDevice: async () => device,
    }) },
  });
  // The real ORT sets env.webgpu.device when the encoder session runs on webgpu; parakeet-js.ts refuses a GPU row without it.
  globalThis.ort = { env: { wasm: { wasmPaths: 'file:///app/dist/renderer/assets/' }, webgpu: { device } } };
  return { lose: () => lose({ reason: 'unknown', message: 'TDR' }) };
}

async function runWorker(msg, ms = 400) {
  const from = posted.length;
  await self.onmessage({ data: msg });
  await new Promise((r) => setTimeout(r, ms));
  return posted.slice(from);
}
const initMsg = { type: 'init', backend: 'webgpu-hybrid', encoderQuant: 'fp16', urls: URLS };

describe('1 - a device loss during warmup is not a capability verdict', () => {
  test('warmup rejects BEFORE the loss is reported: still tagged as a device failure', () => capture(async () => {
    const gpu = fakeGpu();
    globalThis.__parakeet = {
      fromUrls: async () => ({ transcribe: async () => { setTimeout(gpu.lose, 10); throw new Error('device hung'); } }),
    };
    const error = (await runWorker(initMsg)).find((m) => m.type === 'error');
    assert.strictEqual(error.phase, 'device', String(error.message));
    assert.strictEqual(failureKind.classifyFailure({ ...error, timedOut: false }), 'unknown');
  }));

  test('a warmup failure with the device intact is still capability evidence', () => capture(async () => {
    fakeGpu();
    globalThis.__parakeet = { fromUrls: async () => ({ transcribe: async () => { throw new Error('no f16'); } }) };
    const error = (await runWorker(initMsg)).find((m) => m.type === 'error');
    assert.deepStrictEqual([error.phase, error.bytesVerified], ['warmup', true]);
  }));

  test('the fp16 verdict is for this session only and is never persisted', () => {
    store.clear();
    const verdict = createFp16Verdict(localStorage);
    verdict.noteFailure('fp16', 'capability');
    verdict.noteFailure('fp16', 'capability');
    assert.strictEqual(verdict.isBroken(), true);
    assert.deepStrictEqual([...store], [], 'nothing written');
    assert.strictEqual(createFp16Verdict(localStorage).isBroken(), false, 'next launch tries fp16 again');
  });
});

describe('2 - fp16 is never pruned automatically', () => {
  test('on disk: an fp32 load keeps the fp16 encoder and drops int8', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'g-store-'));
    const tiny = Object.fromEntries(Object.entries(MANIFEST).map(
      ([v, files]) => [v, files.map((f) => ({ name: f.name, bytes: 4, key: f.key }))]));
    for (const f of Object.values(tiny).flat()) fs.writeFileSync(path.join(dir, f.name), 'abcd');
    assert.deepStrictEqual(pruneAfterLoad('fp32', dir, tiny), ['encoder-model.int8.onnx']);
    assert.ok(fs.existsSync(path.join(dir, 'encoder-model.fp16.onnx')));
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

/** An IndexedDB holding both encoders. `hold` delays every delete until released. */
function fakeIdb({ hold } = {}) {
  const keys = new Set(['x--encoder-model.fp16.onnx', 'x--encoder-model.onnx', 'x--encoder-model.onnx.data']);
  const request = (result, after) => {
    const r = { result };
    (after ?? Promise.resolve()).then(() => queueMicrotask(() => r.onsuccess?.()));
    return r;
  };
  const objectStore = {
    getAllKeys: () => request([...keys]),
    delete: (k) => { keys.delete(k); return request(undefined, hold); },
  };
  const db = { transaction: () => ({ objectStore: () => objectStore }), close() {} };
  globalThis.indexedDB = { open: () => request(db) };
  return keys;
}

describe('IndexedDB', () => {
  test('2 - an fp32 load keeps the cached fp16 encoder', () => capture(async () => {
    const keys = fakeIdb();
    try {
      await commitModelCache('fp32');
      assert.ok(keys.has('x--encoder-model.fp16.onnx'));
      assert.strictEqual(keys.size, 3);
    } finally { delete globalThis.indexedDB; }
  }));

  test('preparing the cache waits for a prune that is still in flight', () => capture(async () => {
    let release;
    fakeIdb({ hold: new Promise((r) => { release = r; }) });
    try {
      const prune = commitModelCache('fp16');
      let prepared = false;
      const prep = prepareModelCache('fp16').then(() => { prepared = true; });
      await settle();
      assert.strictEqual(prepared, false, 'a load must not start while files are being deleted');
      release();
      await Promise.all([prune, prep]);
      assert.strictEqual(prepared, true);
    } finally { delete globalThis.indexedDB; }
  }));
});

async function readyOrchestrator() {
  const worker = new FakeWorker();
  const orch = new InferenceOrchestrator(() => worker);
  const lost = [];
  orch.onLost = (r) => lost.push(r);
  const init = orch.initialize('webgpu-hybrid', undefined, 'fp16');
  await settle();
  worker.emit({ type: 'ready' });
  await init;
  const reply = async (message) => {
    const p = orch.transcribe(new Float32Array(8));
    p.catch(() => {});
    worker.emit(message);
    await p.catch(() => {});
  };
  return { orch, worker, lost, reply };
}

describe('5 - only timeouts and device loss tear the model down', () => {
  test('per-input error replies never do', () => capture(async () => {
    const { orch, lost, reply } = await readyOrchestrator();
    for (let i = 0; i < 4; i++) await reply({ type: 'error', message: 'bad input' });
    assert.strictEqual(orch.isReady(), true);
    assert.strictEqual(lost.length, 0);
  }));

  test('two device-phase replies do', () => capture(async () => {
    const { orch, lost, reply } = await readyOrchestrator();
    await reply({ type: 'error', message: 'x', phase: 'device' });
    await reply({ type: 'error', message: 'x', phase: 'device' });
    assert.deepStrictEqual([orch.isReady(), lost.length], [false, 1]);
  }));

  test('two timeouts do', (t) => capture(async () => {
    const { orch, lost } = await readyOrchestrator();
    t.mock.timers.enable({ apis: ['setTimeout'] });
    for (let i = 0; i < 2; i++) {
      const p = orch.transcribe(new Float32Array(8));
      p.catch(() => {});
      t.mock.timers.tick(120_000);
      await p.catch(() => {});
    }
    assert.deepStrictEqual([orch.isReady(), lost.length], [false, 1]);
  }));

  test('the worker tags a failed transcription after a loss as a device failure', () => capture(async () => {
    const gpu = fakeGpu();
    let broken = false;
    globalThis.__parakeet = {
      fromUrls: async () => ({ transcribe: async () => { if (broken) throw new Error('x'); return {}; } }),
    };
    await runWorker(initMsg, 0);
    const input = async () => (await runWorker({ type: 'transcribe', audio: new Float32Array(8), sampleRate: 16000 }))
      .find((m) => m.type === 'error');
    broken = true;
    assert.notStrictEqual((await input()).phase, 'device');
    gpu.lose();
    await settle();
    assert.strictEqual((await input()).phase, 'device', '"Model not loaded" after a loss');
  }));
});

describe('9 - the loopback token never reaches a log', () => {
  test('the worker', async () => {
    const lines = await capture(async () => {
      fakeGpu();
      globalThis.__parakeet = { fromUrls: async () => { throw new Error(`fetch ${URLS.encoderUrl} failed`); } };
      await runWorker(initMsg);
    });
    assert.ok(lines.length);
    assert.ok(!lines.some((l) => l.includes(TOKEN)), lines.find((l) => l.includes(TOKEN)));
  });

  test('the orchestrator', async () => {
    const lines = await capture(async () => {
      const worker = new FakeWorker();
      const orch = new InferenceOrchestrator(() => worker);
      const init = orch.initialize('webgpu-hybrid');
      init.catch(() => {});
      await settle();
      worker.emit({ type: 'error', message: `fetch ${URLS.encoderUrl} failed`, phase: 'session-create' });
      await init.catch(() => {});
    });
    assert.ok(lines.some((l) => /Init failed/.test(l)));
    assert.ok(!lines.some((l) => l.includes(TOKEN)), lines.find((l) => l.includes(TOKEN)));
  });

  test('errorForLog, which CaptureApp uses', () => {
    const line = failureKind.errorForLog(new Error(`could not load ${URLS.encoderUrl} or blob:file:///abc`));
    assert.match(line, /could not load <url> or <url>/);
    assert.ok(!line.includes(TOKEN));
  });
});

describe('6 - retrying a GPU recording while CPU is selected says what to do', () => {
  test('CPU selected: switch back; GPU selected: it is loading', () => {
    assert.strictEqual(signals.retryRefusal({ engine: 'local' }, false).detail, 'Switch back to GPU to retry');
    assert.match(signals.retryRefusal({ engine: 'webgpu' }, true).detail, /Loading the GPU model/);
  });
});

describe('3 - capture stall recovery is opt-in', () => {
  test('the one switch: off unless set to "on"', () => {
    for (const value of [null, 'off', '1']) assert.strictEqual(captureRecoveryOptedIn({ getItem: () => value }), false);
    assert.strictEqual(captureRecoveryOptedIn({ getItem: () => 'on' }), true);
    assert.strictEqual(captureRecoveryOptedIn({ getItem: () => { throw new Error('no storage'); } }), false);
  });

  test('a fresh AudioCapture has recovery off', () => {
    assert.strictEqual(new AudioCapture().recoveryEnabled, false);
  });
});

describe('welcome screen version', () => {
  test('an unknown version shows nothing rather than a stale number', async () => {
    const React = (await import('react')).default;
    const { renderToStaticMarkup } = await import('react-dom/server');
    globalThis.React = React; // the test loader emits classic JSX
    const { WelcomeScreen, loadWelcomeVersion } = await import('../app/renderer/app/components/WelcomeScreen.tsx');
    const html = (props) => renderToStaticMarkup(React.createElement(WelcomeScreen, { onDismiss() {}, ...props }));
    assert.doesNotMatch(html({}), />v(<!-- -->)?\d/);
    assert.match(html({ version: '7.8.9' }), /7\.8\.9/);
    assert.strictEqual(await loadWelcomeVersion(undefined), '');
    assert.strictEqual(await loadWelcomeVersion({ getAppVersion: async () => { throw new Error('x'); } }), '');
    assert.strictEqual(await loadWelcomeVersion({ getAppVersion: async () => '7.8.9' }), '7.8.9');
  });
});
