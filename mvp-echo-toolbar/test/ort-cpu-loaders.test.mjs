/**
 * Lane I: Cohere Nano and Fluid Mini as CPU rows, run on ONNX Runtime Web's WASM CPU EP in a
 * worker_thread (no native binary). The model-run tests use the REAL shipped path: the registry row,
 * `ensureModel` (sha256-checked download into the test cache), the CPU loader, the worker.
 * No silent skip: when a model cannot be fetched the test FAILS.
 * These are Linux-native Node runs (not Windows, not Wine, not the packaged exe).
 */
import { describe, test, after } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { cacheRoot, ensureModel } from '../scripts/lib/test-models.mjs';
import { wer } from '../scripts/wine-check.mjs';

const require = createRequire(import.meta.url);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const registry = require('../app/stt/model-registry');
const loaders = require('../app/stt/adapters/loaders');
const ortCpu = require('../app/stt/adapters/loaders/ort-wasm-cpu');
const { LocalModelManager } = require('../app/stt/local-model-manager');
const { encodeWav16 } = require('../app/stt/wav-encode');

const REF_WAV = path.join(REPO, 'test/fixtures/wine-ref/ref.wav');
const REF_TXT = fs.readFileSync(path.join(REPO, 'test/fixtures/wine-ref/ref.txt'), 'utf8');
const words = (s) => String(s).toLowerCase().replace(/[^a-z0-9'\s]/g, ' ').split(/\s+/).filter(Boolean);
const ROWS = [
  { id: 'local-cohere-nano', loader: 'cohere-ort' },
  { id: 'local-fluid-speech-mini', loader: 'fluid-mini-ort' },
];

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mvp-ort-cpu-'));
after(async () => { await ortCpu.disposeAll(); fs.rmSync(tmp, { recursive: true, force: true }); });

describe('contract: CPU loaders on the ORT WASM CPU EP', () => {
  for (const { id, loader } of ROWS) {
    test(`${loader} is a real CPU loader that the sidecar adapter can drive (${id})`, () => {
      const l = loaders.getLoader(loader);
      assert.ok(l, `${loader} is registered`);
      assert.strictEqual(l.runtime, true);
      // No buildArgs: the persistent sherpa host must not try to take these rows.
      assert.strictEqual(typeof l.buildArgs, 'undefined');
      for (const fn of ['transcribe', 'isAvailable', 'getHealth']) assert.strictEqual(typeof l[fn], 'function', fn);
      const row = registry.get(id);
      assert.strictEqual(row.loader, loader);
      assert.strictEqual(row.engine, 'local');
      assert.strictEqual(registry.LOADERS[loader].runtime, true);
    });
  }

  test('a missing file or a wrong role set is a structured failure, never a throw or a CDN fetch', async () => {
    const l = loaders.getLoader('cohere-ort');
    const r = await l.transcribe(REF_WAV, { row: registry.get('local-cohere-nano'), files: [] });
    assert.strictEqual(r.success, false);
    assert.ok(r.error && r.code);
    assert.strictEqual(await l.isAvailable({ files: [] }), false);
  });

  test('the worker never points ORT at a CDN or a non-file wasm location', () => {
    assert.throws(() => ortCpu.assertLocalWasmPaths('https://cdn.jsdelivr.net/npm/onnxruntime-web@1.30.0/dist/'), /local/);
    assert.doesNotThrow(() => ortCpu.assertLocalWasmPaths('/opt/app/node_modules/onnxruntime-web/dist/'));
  });

  test('ORT is the pinned 1.30.0 copy, resolved from onnxruntime-web (no nested copy preferred)', () => {
    const ort = ortCpu.resolveOrtEntry();
    assert.match(ort.entry, /onnxruntime-web[\\/]dist[\\/]ort\.node\.min\.js$/);
    assert.strictEqual(ort.version, '1.30.0');
  });
});

describe('real shipped path: files from the registry row -> loader -> worker (Linux Node, ORT-Web wasm)', { skip: process.platform === 'win32' }, () => {
  const cache = cacheRoot();
  for (const { id, loader } of ROWS) {
    test(`${id}: ref clip WER, 0 words on silence, two runs equal`, { timeout: 900000 }, async () => {
      const row = registry.get(id);
      const got = await ensureModel(row, { root: cache, log: () => {} });
      assert.ok(got.ok, `model files for ${id} could not be obtained: ${got.reason}`);
      const manager = new LocalModelManager({ registry, modelsRoot: cache });
      assert.ok(manager.isModelDownloaded(id), `${id} is on disk at its recorded sizes`);
      const files = manager.getModelFiles(id).map((f) => ({ ...f, path: path.resolve(f.path) }));
      const ctx = { row, files, numThreads: row.loaderOptions && row.loaderOptions.numThreads, timeoutMs: 600000 };
      const l = loaders.getLoader(loader);
      assert.strictEqual(await l.isAvailable(ctx), true);

      const silence = path.join(tmp, `${id}-silence.wav`);
      fs.writeFileSync(silence, encodeWav16(new Float32Array(16000 * 3), 16000));
      const t0 = Date.now();
      const first = await l.transcribe(REF_WAV, ctx);
      const firstMs = Date.now() - t0;
      assert.ok(first.success, `first run: ${first.error}`);
      const w = wer(REF_TXT, first.text);
      assert.ok(w <= 0.3, `${id}: WER ${w} on the reference clip`);
      const t1 = Date.now();
      const second = await l.transcribe(REF_WAV, ctx);
      const warmMs = Date.now() - t1;
      assert.ok(second.success, `second run: ${second.error}`);
      assert.strictEqual(second.text, first.text, 'two runs of the same clip give the same text');
      const quiet = await l.transcribe(silence, ctx);
      assert.ok(quiet.success, `silence run: ${quiet.error}`);
      assert.strictEqual(words(quiet.text).length, 0, 'silence gives 0 words');
      const health = await l.getHealth(ctx);
      assert.strictEqual(health.status, 'ready');
      assert.ok(health.ep && /wasm/.test(health.ep), `the EP actually used is reported (${health.ep})`);
      const stats = ortCpu.lastStats(id);
      // Counts only, never text.
      console.log(`# ${id}: wer=${w.toFixed(3)} firstMs=${firstMs} warmMs=${warmMs} loadMs=${stats && stats.loadMs} ep=${health.ep} words=${words(first.text).length}`);
      assert.ok(warmMs < firstMs, 'the warm call is faster than the first (model stays loaded)');
    });
  }
});

test('a decode that times out drops its worker; the next call gets a fresh one', async (t) => {
  const threads = require('node:worker_threads');
  const { EventEmitter } = require('node:events');
  const workers = [];
  class FakeWorker extends EventEmitter {
    constructor() {
      super();
      this.hung = workers.length === 0; this.terminated = false;
      workers.push(this);
      setImmediate(() => this.emit('message', { type: 'ready', loadMs: 1, ep: 'wasm' }));
    }
    postMessage(m) { if (!this.hung) setImmediate(() => this.emit('message', { type: 'result', id: m.id, text: 'ok', ms: 1 })); }
    terminate() { this.terminated = true; return Promise.resolve(); }
    unref() {}
  }
  const key = require.resolve('../app/stt/adapters/loaders/ort-wasm-cpu');
  const saved = require.cache[key];
  delete require.cache[key];
  const RealWorker = threads.Worker;
  threads.Worker = FakeWorker;
  const fresh = require(key);
  threads.Worker = RealWorker;
  t.after(async () => { await fresh.disposeAll(); delete require.cache[key]; if (saved) require.cache[key] = saved; });

  const loader = fresh.makeLoader({ name: 'fx', kind: 'fx', roles: ['model'] });
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ort-hang-')), 'm.bin');
  fs.writeFileSync(file, 'x');
  const ctx = { row: { id: 'fx-hang' }, files: [{ arg: '--model', path: file }], timeoutMs: 50 };
  const first = await loader.transcribe('a.wav', ctx);
  assert.equal(first.success, false);
  assert.match(first.error, /no answer/);
  assert.equal(workers[0].terminated, true, 'the hung worker is dropped');
  const second = await loader.transcribe('a.wav', ctx);
  assert.equal(second.success, true, second.error);
  assert.equal(workers.length, 2);
});
