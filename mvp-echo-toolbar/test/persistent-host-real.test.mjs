// Persistent CPU host with the REAL sherpa-onnx-node addon and the bundled 110M CTC model
// (repo-relative; nothing from /tmp or ~/.cache). Missing addon or model FAILS, never skips.
// Real run on this box's native Linux addon; not Windows, not Wine, not a packaged exe.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ph = require('../app/stt/persistent-host');
const { nodeUtilityFork } = require('../testkit/node-utility-fork');

const MODEL = path.join(ROOT, 'sherpa_onnx_models/sherpa-onnx-nemo-parakeet-tdt_ctc-110m-en-int8');
const WAV = path.join(ROOT, 'test/fixtures/wine-ref/ref.wav');
const REF = fs.readFileSync(path.join(ROOT, 'test/fixtures/wine-ref/ref.txt'), 'utf8');
const norm = (s) => String(s).toLowerCase().replace(/[^a-z0-9'\s]/g, ' ').replace(/'/g, '').replace(/\s+/g, ' ').trim();
const ctx = () => ({
  modelId: 'local-fast', loaderName: 'sherpa-nemo-ctc', binaryPath: '/unused', cwd: MODEL,
  args: [`--nemo-ctc-model=${path.join(MODEL, 'model.int8.onnx')}`, `--tokens=${path.join(MODEL, 'tokens.txt')}`, '--num-threads=4', WAV],
});

test('the real addon decodes the reference clip through createWorkerHost; warm is faster than cold', { timeout: 120000 }, async () => {
  assert.ok(fs.existsSync(path.join(ROOT, 'node_modules/sherpa-onnx-node')), 'sherpa-onnx-node is not installed: run npm install');
  assert.ok(fs.existsSync(path.join(MODEL, 'model.int8.onnx')), 'the bundled 110M model is missing from the repo');
  const logs = [];
  // default backend = addon, real createAddonHost; Node stands in for Electron's utilityProcess
  const pool = new ph.PersistentHostPool({ log: (m) => logs.push(m), fork: nodeUtilityFork });
  try {
    const t0 = Date.now();
    const cold = await pool.transcribe(WAV, ctx());
    const coldMs = Date.now() - t0;
    assert.equal(cold.success, true, cold.error);
    assert.equal(cold.persistent, true);
    const t1 = Date.now();
    const warm = await pool.transcribe(WAV, ctx());
    const warmMs = Date.now() - t1;
    assert.equal(warm.success, true, warm.error);
    assert.equal(norm(warm.text), norm(cold.text), 'two decodes of one clip must match');
    // word-level agreement with the reference text (the row's wine-check WER is 0 on this clip)
    const ref = new Set(norm(REF).split(' ')); const got = norm(cold.text).split(' ');
    const hit = got.filter((w) => ref.has(w)).length / Math.max(1, got.length);
    assert.ok(hit >= 0.9, `word overlap ${hit}`);
    assert.ok(warmMs < coldMs, `warm ${warmMs} ms should be under cold ${coldMs} ms`);
    const st = pool.stateFor('local-fast');
    assert.equal(st.persistent, true);
    assert.equal(st.fallbackReason, null);
    assert.equal(st.backoffSeconds, 0);
    assert.ok(!logs.join('\n').includes(norm(cold.text).split(' ')[0] + ' ' + norm(cold.text).split(' ')[1]), 'no dictated text in logs');
    console.log(`real addon: cold ${coldMs} ms, warm ${warmMs} ms, overlap ${hit.toFixed(2)}`);
  } finally { await pool.dispose(); }
});

test('a failed start is loud: result says persistent:false with the reason, and the state shows the reason and the cooldown', async () => {
  const logs = [];
  const pool = new ph.PersistentHostPool({ createAddonHost: async () => { throw new Error('addon missing'); }, log: (m) => logs.push(m), cooldownMs: 300000 });
  const r = await pool.transcribe(WAV, ctx());
  assert.equal(r.success, false);
  assert.equal(r.fallback, true);
  assert.match(r.error, /addon missing/);
  const st = pool.stateFor('local-fast');
  assert.equal(st.persistent, false);
  assert.match(st.fallbackReason, /addon missing/);
  assert.ok(st.backoffSeconds > 290 && st.backoffSeconds <= 300, `backoff ${st.backoffSeconds}`);
  assert.ok(logs.some((l) => /persistent=false/.test(l) && /spawn-per-call/.test(l)), 'the log line says persistent=false');
  const again = await pool.transcribe(WAV, ctx());
  assert.match(again.error, /backing off/);
  assert.match(pool.stateFor('local-fast').fallbackReason, /backing off/);
});

test('the engine manager surfaces persistent:false and the reason on the row state and the health', async () => {
  const { EngineManager } = require('../app/stt/engine-manager');
  const fake = new ph.PersistentHostPool({ createAddonHost: async () => { throw new Error('addon missing'); }, log: () => {} });
  const self = { persistentHost: fake, _persistentContext: () => ctx(), getPersistentState: (id) => fake.stateFor(id) };
  const r = await EngineManager.prototype._tryPersistentHost.call(self, WAV, 'local-fast');
  assert.equal(r, null);
  assert.equal(self._lastPersistentRoute.persistent, false);
  assert.match(self._lastPersistentRoute.reason, /addon missing/);
  const state = EngineManager.prototype.getPersistentState.call(self, 'local-fast');
  assert.equal(state.persistent, false);
  assert.match(state.fallbackReason, /addon missing/);
  assert.ok(state.backoffSeconds > 0);
});
