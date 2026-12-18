/**
 * WP5: the worker loads from a spec, dispatched by `loader`. Unknown loaders and
 * stubs fail in a structured way (never a throw, never an fp16 strike), the ORT
 * wasm path is set before any session exists, and the default transcribe call is
 * unchanged while `{words:true}` adds timestamps.
 */
import { register } from 'node:module';
import { test, describe } from 'node:test';
import assert from 'node:assert';
import { createRequire } from 'node:module';

// onnxruntime-web is aliased by vite in the app; here it is one fake module.
const ORT_STUB = 'export default (globalThis.__ort ??= { env: { wasm: {} } });';
register(`data:text/javascript,${encodeURIComponent(`export async function resolve(s, c, next) {
  if (s === 'onnxruntime-web') return { url: 'data:text/javascript,' + encodeURIComponent(${JSON.stringify(ORT_STUB)}), shortCircuit: true };
  return next(s, c);
}`)}`);

const { spawn, fakeMachine, STORE_URLS } = await import('../testkit/worker-harness.mjs');
const { WEBGPU_LOADERS, getLoader, loadWithSpec, specFromMessage } = await import('../app/renderer/app/webgpu/loaders/index.ts');
const { encoderQuantFor } = await import('../app/renderer/app/webgpu/loaders/quant.ts');
const { resolveLoadSpec } = await import('../app/renderer/app/init-wiring.ts');
const { describeFailure, LoadError } = await import('../app/renderer/app/webgpu/failure-kind.ts');
const { InferenceOrchestrator } = await import('../app/renderer/app/webgpu/inference-orchestrator.ts');
const require = createRequire(import.meta.url);
const registry = require('../app/stt/model-registry.js');
const { buildLoadSpec } = require('../app/stt/adapters/loaders/webgpu-specs.js');

const quiet = async (fn) => {
  const { error, warn, log } = console;
  Object.assign(console, { error() {}, warn() {}, log() {} });
  try { return await fn(); } finally { Object.assign(console, { error, warn, log }); }
};

const { filenames, ...URLS } = STORE_URLS;
const spec = (over = {}) => ({
  modelId: 'row-a', loader: 'parakeet-js', variant: 'fp16', urls: { ...URLS }, filenames, loaderOptions: {}, ...over,
});

/** Post one message to a real worker and collect what it says until `until`. */
async function drive(messages, until) {
  const worker = spawn();
  const replies = [];
  worker.addEventListener('message', (e) => replies.push(e.data));
  for (const m of messages) worker.postMessage(m);
  for (let i = 0; i < 300; i++) {
    const found = replies.find((r) => r.type === until);
    if (found) return { found, replies, worker };
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`no ${until} reply: ${JSON.stringify(replies)}`);
}
const init = (s, extra = {}) => ({ type: 'init', backend: 'webgpu-hybrid', encoderQuant: 'fp16', spec: s, ...extra });

describe('the loader table', () => {
  test('its names equal the registry LOADERS names for the webgpu engine', () => {
    const wanted = Object.entries(registry.LOADERS).filter(([, v]) => v.engine === 'webgpu').map(([k]) => k).sort();
    assert.deepStrictEqual(Object.keys(WEBGPU_LOADERS).sort(), wanted);
  });

  test('a loader is runtime:true exactly when the registry says it has a runtime', () => {
    for (const [name, loader] of Object.entries(WEBGPU_LOADERS)) {
      assert.strictEqual(loader.runtime, registry.LOADERS[name].runtime, name);
      assert.strictEqual(loader.name, name);
    }
  });

  test('getLoader refuses names that are not own keys', () => {
    for (const bad of ['constructor', '__proto__', 'toString', '', undefined, null, 5]) assert.strictEqual(getLoader(bad), null);
  });
});

describe('stubs and unknown loaders fail in a structured way', () => {
  const touched = [];
  const env = new Proxy({}, { get: (_t, k) => { touched.push(k); return () => { throw new Error('stub used env'); }; } });

  for (const name of ['earshot']) {
    test(`${name} resolves {ok:false, code:'loader-unavailable'} and touches nothing`, async () => {
      const r = await loadWithSpec(spec({ loader: name }), env);
      assert.strictEqual(r.ok, false);
      assert.strictEqual(r.code, 'loader-unavailable');
      assert.match(r.error, /^unavailable: /);
      assert.deepStrictEqual(touched, []);
    });
  }

  test('an unknown loader name is a failure, not a throw', async () => {
    const r = await loadWithSpec(spec({ loader: 'nope' }), env);
    assert.deepStrictEqual([r.ok, r.code], [false, 'loader-unavailable']);
    assert.match(r.error, /nope/);
  });

  test('a prototype name is not a loader', async () => {
    const r = await loadWithSpec(spec({ loader: 'constructor' }), env);
    assert.strictEqual(r.ok, false);
  });

  test('the worker reports a refusal as phase loader with its code, and never says ready', async () => {
    await quiet(async () => {
      fakeMachine();
      const { found, replies } = await drive([init(spec({ loader: 'earshot' }))], 'error');
      assert.strictEqual(found.phase, 'loader');
      assert.strictEqual(found.code, 'loader-unavailable');
      assert.ok(!replies.some((r) => r.type === 'ready'));
    });
  });

  test("a loader refusal is kind 'unknown', never capability, so it cannot strike fp16", () => {
    for (const bytesVerified of [false, true]) {
      const failure = describeFailure(new LoadError('x', 'loader', { bytesVerified }));
      assert.strictEqual(failure.kind, 'unknown');
    }
  });

  test("through the orchestrator the failure keeps its phase and code", async () => {
    await quiet(async () => {
      fakeMachine();
      const orch = new InferenceOrchestrator(() => spawn());
      const err = await orch.initialize('webgpu-hybrid', undefined, 'fp16', spec({ loader: 'earshot' })).catch((e) => e);
      assert.strictEqual(err.phase, 'loader');
      assert.strictEqual(err.code, 'loader-unavailable');
      assert.strictEqual(describeFailure(err).kind, 'unknown');
      assert.strictEqual(orch.isReady(), false);
    });
  });

  test('a spec with no model files is not-installed, not a hub download', async () => {
    await quiet(async () => {
      const m = fakeMachine();
      let fetched = 0;
      globalThis.__parakeet.getParakeetModel = async () => { fetched++; return { urls: {}, filenames }; };
      const { found } = await drive([init(spec({ urls: {} }))], 'error');
      assert.strictEqual(found.code, 'not-installed');
      assert.strictEqual(fetched, 0);
      assert.deepStrictEqual(m.reads, []);
    });
  });
});

describe('the parakeet-js loader', () => {
  test('loads the spec urls with the upstream filenames and answers ready with the model id', async () => {
    await quiet(async () => {
      const m = fakeMachine();
      const seen = [];
      m.createModel = async (cfg) => { seen.push(cfg); return { transcribe: async () => ({ utterance_text: '' }) }; };
      const { found } = await drive([init(spec())], 'ready');
      assert.strictEqual(found.modelId, 'row-a');
      assert.strictEqual(seen.length, 1);
      assert.strictEqual(seen[0].encoderUrl, URLS.encoderUrl);
      assert.deepStrictEqual(seen[0].filenames, filenames);
      assert.strictEqual(seen[0].preprocessorBackend, 'js');
    });
  });

  test('a spec main built from a registry row loads end to end', async () => {
    await quiet(async () => {
      const m = fakeMachine();
      const row = registry.get('webgpu-parakeet-0.6b');
      const variant = Object.keys(row.variants)[0];
      const built = buildLoadSpec(row, variant, registry.filesFor(row.id, variant), (f) => `http://127.0.0.1:1/T/${f.name}`);
      assert.strictEqual(built.ok, true, JSON.stringify(built));
      const seen = [];
      m.createModel = async (cfg) => { seen.push(cfg); return { transcribe: async () => ({ utterance_text: '' }) }; };
      const { found } = await drive([init(built.spec)], 'ready');
      assert.strictEqual(found.modelId, row.id);
      assert.ok(seen[0].encoderUrl && seen[0].decoderUrl && seen[0].tokenizerUrl);
    });
  });

  test('the legacy urls message still loads, as a parakeet-js spec', () => {
    const s = specFromMessage({ urls: { ...STORE_URLS } });
    assert.strictEqual(s.loader, 'parakeet-js');
    assert.deepStrictEqual(s.filenames, filenames);
    assert.strictEqual(s.urls.encoderUrl, URLS.encoderUrl);
    assert.ok(!('filenames' in s.urls));
  });

  test('no files at all is the explicit debug-hub spec, only reachable by sending nothing', () => {
    assert.strictEqual(specFromMessage({}).debugHub, true);
    assert.strictEqual(specFromMessage({ spec: spec() }).debugHub, undefined);
  });

  test('the default transcribe asks for no timestamps and replies without words', async () => {
    await quiet(async () => {
      const m = fakeMachine();
      const calls = [];
      m.createModel = async () => ({
        transcribe: async (_a, _r, opts) => { calls.push(opts); return { utterance_text: 'hi', words: [{ text: 'hi' }], metrics: { total_ms: 7 } }; },
      });
      const { worker, replies } = await drive([init(spec())], 'ready');
      worker.postMessage({ type: 'transcribe', audio: new Float32Array(1600), sampleRate: 16000 });
      for (let i = 0; i < 200 && !replies.some((r) => r.type === 'transcription-result'); i++) await new Promise((r) => setTimeout(r, 5));
      const result = replies.find((r) => r.type === 'transcription-result');
      assert.strictEqual(result.text, 'hi');
      assert.ok(!('words' in result));
      assert.strictEqual(result.processingTime, 7);
      assert.strictEqual(calls.at(-1).returnTimestamps, false);
    });
  });

  test('{words:true} turns timestamps on and returns the word list', async () => {
    await quiet(async () => {
      const m = fakeMachine();
      const calls = [];
      m.createModel = async () => ({
        transcribe: async (_a, _r, opts) => { calls.push(opts); return { utterance_text: 'hi there', words: [{ text: 'hi' }, { text: 'there' }], metrics: {} }; },
      });
      const { worker, replies } = await drive([init(spec())], 'ready');
      worker.postMessage({ type: 'transcribe', audio: new Float32Array(1600), sampleRate: 16000, words: true });
      for (let i = 0; i < 200 && !replies.some((r) => r.type === 'transcription-result'); i++) await new Promise((r) => setTimeout(r, 5));
      const result = replies.find((r) => r.type === 'transcription-result');
      assert.deepStrictEqual(result.words, [{ text: 'hi' }, { text: 'there' }]);
      assert.strictEqual(calls.at(-1).returnTimestamps, true);
    });
  });

  test('through the orchestrator: default call posts no words flag, {words:true} posts it and returns words', async () => {
    await quiet(async () => {
      const m = fakeMachine();
      m.createModel = async () => ({
        transcribe: async (_a, _r, opts) => ({ utterance_text: 'x', ...(opts?.returnTimestamps ? { words: [{ text: 'x' }] } : {}), metrics: {} }),
      });
      const workers = [];
      const orch = new InferenceOrchestrator(() => { const w = spawn(); workers.push(w); return w; });
      await orch.initialize('webgpu-hybrid', undefined, 'fp16', spec());
      assert.strictEqual(orch.getModelId(), 'row-a');
      const plain = await orch.transcribe(new Float32Array(1600), 16000);
      assert.ok(!('words' in plain));
      const timed = await orch.transcribe(new Float32Array(1600), 16000, { words: true });
      assert.deepStrictEqual(timed.words, [{ text: 'x' }]);
      orch.dispose();
      assert.strictEqual(orch.getModelId(), null);
    });
  });
});

describe('ORT wasm path', () => {
  test('is set on the ort the loader will use BEFORE parakeet.js creates a model', async () => {
    await quiet(async () => {
      const m = fakeMachine();
      const ort = (await import('onnxruntime-web')).default;
      ort.env.wasm.wasmPaths = undefined;
      const saved = globalThis.self.location;
      globalThis.self.location = { href: 'file:///C:/app/dist/renderer/assets/inference-worker-abc123.js' };
      let atCreate;
      m.createModel = async () => { atCreate = ort.env.wasm.wasmPaths; return { transcribe: async () => ({ utterance_text: '' }) }; };
      try {
        await drive([init(spec())], 'ready');
        assert.strictEqual(atCreate, 'file:///C:/app/dist/renderer/assets/ort/');
      } finally { globalThis.self.location = saved; }
    });
  });

  test('no worker location (cannot find the bundled runtime): the load FAILS loudly, no CDN fallback, no session created', async () => {
    await quiet(async () => {
      const m = fakeMachine();
      const saved = globalThis.self.location;
      globalThis.self.location = undefined;
      let created = 0;
      m.createModel = async () => { created++; return { transcribe: async () => ({ utterance_text: '' }) }; };
      try {
        const { found } = await drive([init(spec())], 'error');
        assert.strictEqual(found.type, 'error');
        assert.match(found.message, /no CDN fallback/);
        assert.strictEqual(created, 0);
      } finally { globalThis.self.location = saved; }
    });
  });

  test('a WebGPU row whose encoder ended on WASM (no GPU device) fails the load, through the real worker', async () => {
    await quiet(async () => {
      const m = fakeMachine();
      m.webgpuDevice = false;
      m.createModel = async () => ({ transcribe: async () => ({ utterance_text: '' }) });
      const { found } = await drive([init(spec())], 'error');
      assert.match(found.message, /refusing to serve a GPU row from the CPU/);
      assert.strictEqual(found.phase, 'session-create');
    });
  });
});

describe('S1: the variant main answers with is what the renderer and the worker use', () => {
  const fluid = registry.list().find((r) => r.engine === 'webgpu' && Object.keys(r.variants || {}).join() === 'fp32' && r.loaderOptions?.encoderQuant);
  const mainSpec = () => {
    const built = buildLoadSpec(fluid, 'fp32', registry.filesFor(fluid.id, 'fp32'), (f) => `http://127.0.0.1:1/T/${f.name}`);
    assert.strictEqual(built.ok, true, JSON.stringify(built));
    return built.spec;
  };
  /** A session that fails, so a fp16 proof (reads + a wasm decoder session) would show. */
  const failing = (m) => { m.createModel = async () => { throw new Error('could not create session'); }; };

  test('encoderQuantFor: loader options, then the variant, then the probe', () => {
    assert.strictEqual(encoderQuantFor({ variant: 'fp32', loaderOptions: { encoderQuant: 'fp32' } }, 'fp16'), 'fp32');
    assert.strictEqual(encoderQuantFor({ variant: 'fp32', loaderOptions: {} }, 'fp16'), 'fp32');
    assert.strictEqual(encoderQuantFor({ variant: 'fp16', loaderOptions: {} }, 'fp32'), 'fp16');
    assert.strictEqual(encoderQuantFor({ variant: 'int8' }, 'fp16'), 'fp16');
    assert.strictEqual(encoderQuantFor(undefined, 'fp16'), 'fp16');
  });

  test('the renderer reads the variant from the reply, also for the older urls reply', async () => {
    const s = await resolveLoadSpec(async () => ({ success: true, variant: 'fp32', urls: { encoderUrl: 'e' } }), { modelId: 'm', variant: 'fp16' });
    assert.strictEqual(s.variant, 'fp32');
    assert.strictEqual(encoderQuantFor(s, 'fp16'), 'fp32');
  });

  test('the shipped fp32-only row on an fp16-probed machine loads without the fp16 proof', async () => {
    await quiet(async () => {
      const m = fakeMachine();
      failing(m);
      const spec = mainSpec();
      const { found } = await drive([init(spec, { encoderQuant: encoderQuantFor(spec, 'fp16') })], 'error');
      assert.ok(found);
      assert.deepStrictEqual([m.reads.length, m.controls.length], [0, 0], 'no fp16 session proof for an fp32 encoder');
    });
  });

  test('even if a caller still passes fp16, the worker follows the spec', async () => {
    await quiet(async () => {
      const m = fakeMachine();
      failing(m);
      await drive([init(mainSpec(), { encoderQuant: 'fp16' })], 'error');
      assert.deepStrictEqual([m.reads.length, m.controls.length], [0, 0]);
    });
  });

  test('control: an fp16 spec on an fp16 machine does run the proof after a failed session', async () => {
    await quiet(async () => {
      const m = fakeMachine();
      failing(m);
      await drive([init(spec({ variant: 'fp16' }))], 'error');
      assert.ok(m.reads.length > 0, 'the proof reads the model files');
    });
  });

  test('the fp32 spec carries its quantisation into the loader (fromUrls takes none: the url is the quantisation)', async () => {
    await quiet(async () => {
      const m = fakeMachine();
      const seen = [];
      m.createModel = async (cfg) => { seen.push(cfg); return { transcribe: async () => ({ utterance_text: '' }) }; };
      const s = mainSpec();
      const { found } = await drive([init(s, { encoderQuant: 'fp16' })], 'ready');
      assert.strictEqual(found.modelId, fluid.id);
      assert.strictEqual(seen[0].encoderUrl, s.urls.encoderUrl);
      assert.strictEqual(seen[0].encoderDataUrl, s.urls.encoderDataUrl);
      assert.deepStrictEqual(seen[0].filenames, s.filenames);
    });
  });
});
