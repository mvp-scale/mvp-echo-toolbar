// Persistent CPU host, addon backend (Lane F): sherpa-onnx-node in a worker thread, NOT the
// websocket server. Fake host injected; no model or native addon needed.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const ph = require('../app/stt/persistent-host');
const ab = require('../app/stt/persistent-host/addon-backend');
const { encodeWav16 } = require('../app/stt/wav-encode');

const SECRET = 'zebra dictated words';
const tmpWav = () => {
  const p = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pha-test-')), 'a.wav');
  fs.writeFileSync(p, encodeWav16(new Float32Array(1600).fill(0.25), 16000));
  return p;
};
function world({ failCreate = false, failDecode = false } = {}) {
  const w = { created: [], decodes: 0, disposed: 0 };
  w.createAddonHost = async ({ config }) => {
    if (failCreate) throw new Error('addon missing');
    w.created.push(config);
    return { decode: async () => { if (failDecode) throw new Error('boom'); w.decodes++; return SECRET; }, dispose: async () => { w.disposed++; } };
  };
  return w;
}
const mk = (w, extra = {}) => new ph.PersistentHostPool({ createAddonHost: w.createAddonHost, log: () => {}, ...extra });
const ctx = (over = {}) => ({
  modelId: 'm1', loaderName: 'sherpa-nemo-ctc', binaryPath: '/bin/sherpa-onnx-offline',
  args: ['--nemo-ctc-model=/m/model.int8.onnx', '--tokens=/m/tokens.txt', '--num-threads=2', '/tmp/in.wav'], cwd: '/m', ...over,
});

test('configFromArgs: nemo-ctc and nemo-transducer map to addon configs; other layouts are refused', () => {
  const c = ab.configFromArgs(ctx().args);
  assert.equal(c.ok, true);
  assert.equal(c.config.modelConfig.nemoCtc.model, '/m/model.int8.onnx');
  assert.equal(c.config.modelConfig.tokens, '/m/tokens.txt');
  assert.equal(c.config.modelConfig.numThreads, 2);
  assert.equal(c.config.modelConfig.provider, 'cpu');
  const t = ab.configFromArgs(['--encoder=/e', '--decoder=/d', '--joiner=/j', '--tokens=/t', '--model-type=nemo_transducer', '--num-threads=3', 'x.wav']);
  assert.deepEqual(t.config.modelConfig.transducer, { encoder: '/e', decoder: '/d', joiner: '/j' });
  assert.equal(t.config.modelConfig.modelType, 'nemo_transducer');
  assert.equal(ab.configFromArgs(['--cohere-encoder=/e', '--tokens=/t', 'x.wav']).ok, false);
  assert.equal(ab.configFromArgs(['--tokens=/t', 'x.wav']).ok, false);
});

test('addon is the default backend, and the model stays resident across calls', async () => {
  const w = world(); const pool = mk(w); const wav = tmpWav();
  assert.equal(pool.backend, 'addon');
  const a = await pool.transcribe(wav, ctx()); const b = await pool.transcribe(wav, ctx());
  assert.equal(a.success, true); assert.equal(a.text, SECRET); assert.equal(a.persistent, true);
  assert.equal(b.success, true);
  assert.equal(w.created.length, 1); assert.equal(w.decodes, 2);
});

test('switching model disposes the previous host (one resident model)', async () => {
  const w = world(); const pool = mk(w); const wav = tmpWav();
  await pool.transcribe(wav, ctx()); await pool.transcribe(wav, ctx({ modelId: 'm2' }));
  assert.equal(w.created.length, 2); assert.equal(w.disposed, 1);
});

test('cactus and unsupported layouts decline without creating a host', async () => {
  const w = world(); const pool = mk(w); const wav = tmpWav();
  assert.equal((await pool.transcribe(wav, ctx({ loaderName: 'cactus' }))).fallback, true);
  assert.equal((await pool.transcribe(wav, ctx({ args: ['--cohere-encoder=/e', '--tokens=/t', 'x.wav'] }))).fallback, true);
  assert.equal(w.created.length, 0);
});

test('addon missing: decline, back off, do not retry at once', async () => {
  const w = world({ failCreate: true }); const pool = mk(w, { cooldownMs: 60000 }); const wav = tmpWav();
  const r = await pool.transcribe(wav, ctx());
  assert.equal(r.success, false); assert.equal(r.fallback, true);
  const r2 = await pool.transcribe(wav, ctx());
  assert.match(r2.error, /backing off/);
});

test('decode failure: decline, host disposed, backs off', async () => {
  const w = world({ failDecode: true }); const pool = mk(w, { cooldownMs: 60000 }); const wav = tmpWav();
  const r = await pool.transcribe(wav, ctx());
  assert.equal(r.fallback, true); assert.equal(w.disposed, 1);
});

test('prewarm makes the model resident; dispose releases it; no dictated text in logs', async () => {
  const lines = []; const w = world(); const pool = mk(w, { log: (...a) => lines.push(a.join(' ')) }); const wav = tmpWav();
  assert.equal(await pool.prewarm(ctx()), true);
  assert.equal(w.created.length, 1);
  await pool.transcribe(wav, ctx());
  assert.equal(w.created.length, 1);
  await pool.dispose();
  assert.equal(w.disposed, 1);
  assert.ok(!lines.join('\n').includes('zebra'));
});

test('off switch declines', async () => {
  const w = world(); const pool = mk(w, { enabled: false });
  assert.equal((await pool.transcribe(tmpWav(), ctx())).fallback, true);
  assert.equal(w.created.length, 0);
});
