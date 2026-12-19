// Persistent CPU host, addon backend: sherpa-onnx-node in its own utility process, NOT the
// websocket server. Fake host or a Node child standing in; no model or native addon needed.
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
const { nodeUtilityFork } = require('../testkit/node-utility-fork');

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

// The real process host on a fake addon. First sample: -0.5 never returns, -0.75 takes the process down.
const fakeAddon = () => {
  const p = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pha-addon-')), 'fake-addon.js');
  fs.writeFileSync(p, `class OfflineRecognizer {
    createStream() { return { acceptWaveform(w) { this.samples = w.samples; } }; }
    decode(s) {
      if (s.samples[0] < -0.7) process.kill(process.pid, 'SIGKILL');
      if (s.samples[0] < 0) for (;;) {}
    }
    getResult() { return { text: 'ok' }; }
  }
  module.exports = { OfflineRecognizer };`);
  return p;
};
const wavOf = (v) => {
  const p = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pha-test-')), 'a.wav');
  fs.writeFileSync(p, encodeWav16(new Float32Array(1600).fill(v), 16000));
  return p;
};
/** Fails instead of hanging the run when `promise` never settles. */
const settles = (promise, ms = 5000) => {
  let timer;
  return Promise.race([promise, new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('never settled')), ms); })])
    .finally(() => clearTimeout(timer));
};
const gone = (child) => settles(new Promise((res) => {
  if (child.exitCode !== null || child.signalCode !== null) res(); else child.once('exit', res);
}));

/** A pool on the real process host; `children` are the processes it forked. */
function processPool(t, extra = {}, hostOpts = {}) {
  const addonPath = fakeAddon(); const children = []; const lines = [];
  const fork = (...a) => { const c = nodeUtilityFork(...a); children.push(c); return c; };
  const pool = new ph.PersistentHostPool({
    createAddonHost: (a) => ab.createWorkerHost({ ...a, addonPath, fork, ...hostOpts }),
    cooldownMs: 0, log: (m) => lines.push(m), ...extra,
  });
  t.after(async () => { await pool.dispose(); for (const c of children) c.kill('SIGKILL'); });
  return { pool, children, lines, addonPath, fork };
}

test('a hung decode is killed at its deadline and does not block the next call', async (t) => {
  const { pool, children } = processPool(t, {}, { decodeTimeoutMs: 200 });
  const hung = await settles(pool.transcribe(wavOf(-0.5), ctx()));
  assert.equal(hung.fallback, true);
  assert.match(hung.error, /no answer/);
  await gone(children[0]);
  const next = await settles(pool.transcribe(wavOf(0.5), ctx()));
  assert.equal(next.success, true);
  assert.equal(next.text, 'ok');
  assert.equal(children.length, 2);
});

test('a native crash mid-decode: declined, restarted on the next call, this process survives', async (t) => {
  const { pool, children } = processPool(t);
  const r = await settles(pool.transcribe(wavOf(-0.75), ctx()));
  assert.equal(r.fallback, true);
  assert.match(r.error, /process exited/);
  const next = await settles(pool.transcribe(wavOf(0.5), ctx()));
  assert.equal(next.success, true, next.error);
  assert.equal(children.length, 2);
});

test('every pending request is rejected when the child exits', async (t) => {
  const { addonPath, fork, children } = processPool(t);
  const host = await ab.createWorkerHost({ config: {}, addonPath, fork });
  const both = [host.decode(new Float32Array(160).fill(-0.5), 16000), host.decode(new Float32Array(160).fill(0.5), 16000)];
  const settled = Promise.allSettled(both);
  children[0].kill('SIGKILL');
  for (const r of await settles(settled)) { assert.equal(r.status, 'rejected'); assert.match(r.reason.message, /process exited/); assert.equal(r.reason.hostDied, true); }
  await assert.rejects(host.decode(new Float32Array(160), 16000), /gone/);
});

test('a child that dies while idle is noticed: not resident, the reason shows, the next call restarts it', async (t) => {
  const { pool, children, lines } = processPool(t);
  assert.equal((await pool.transcribe(wavOf(0.5), ctx())).success, true);
  children[0].kill('SIGKILL');
  await gone(children[0]);
  assert.equal(pool.stateFor('m1').persistent, false);
  assert.match(pool.stateFor('m1').fallbackReason, /process exited/);
  assert.ok(lines.some((l) => /process exited/.test(l)));
  assert.equal((await settles(pool.transcribe(wavOf(0.5), ctx()))).success, true);
  assert.equal(children.length, 2);
});

test('dispose kills the child', async (t) => {
  const { pool, children } = processPool(t);
  await pool.transcribe(wavOf(0.5), ctx());
  await pool.dispose();
  await gone(children[0]);
  assert.equal(pool.stateFor('m1').fallbackReason, null, 'our own kill is not a crash');
});

test('crash restarts back off (doubling, capped by the cooldown) and stop after five', async () => {
  let at = 1_000_000; let created = 0;
  const pool = new ph.PersistentHostPool({
    createAddonHost: async () => { created++; return { decode: async () => { throw Object.assign(new Error('addon process exited (code 139)'), { hostDied: true }); }, dispose: async () => {} }; },
    now: () => at, log: () => {}, cooldownMs: 10_000, restartBackoffMs: 1000,
  });
  const wav = tmpWav();
  for (const seconds of [1, 2, 4, 8, 10]) {
    await pool.transcribe(wav, ctx());
    assert.equal(pool.stateFor('m1').backoffSeconds, seconds);
    assert.match((await pool.transcribe(wav, ctx())).error, /backing off/);
    at += seconds * 1000;
  }
  await pool.transcribe(wav, ctx()); // the fifth restart crashes too
  assert.equal(created, 6);
  at += 3_600_000;
  assert.match((await pool.transcribe(wav, ctx())).error, /gave up after 5 restarts/);
  assert.equal(await pool.prewarm(ctx()), false);
  assert.equal(created, 6);
  assert.match(pool.stateFor('m1').fallbackReason, /gave up/);
});

test('a decode that succeeds resets the restart count', async () => {
  let at = 0; let die = true;
  const pool = new ph.PersistentHostPool({
    createAddonHost: async () => ({ decode: async () => { if (die) throw Object.assign(new Error('addon process exited'), { hostDied: true }); return 'ok'; }, dispose: async () => {} }),
    now: () => at, log: () => {}, cooldownMs: 60_000, restartBackoffMs: 1000,
  });
  const wav = tmpWav();
  await pool.transcribe(wav, ctx()); at += 1000;
  die = false; assert.equal((await pool.transcribe(wav, ctx())).success, true);
  die = true; await pool.transcribe(wav, ctx());
  assert.equal(pool.stateFor('m1').backoffSeconds, 1);
});

test('the pool gives its worker host a per-decode timeout by default', async (t) => {
  let seen;
  t.mock.method(ab, 'createWorkerHost', async (a) => { seen = a; return { decode: async () => 'x', dispose: async () => {} }; });
  await new ph.PersistentHostPool({ callTimeoutMs: 1234, log: () => {} }).transcribe(tmpWav(), ctx());
  assert.equal(seen.decodeTimeoutMs, 1234);
});

/** A host that takes a while to load, and remembers which are still alive. */
const slowWorld = () => {
  const w = { live: new Set(), loads: [] };
  w.createAddonHost = async ({ config }) => {
    const name = config.modelConfig.nemoCtc.model;
    w.loads.push(name);
    await new Promise((r) => setTimeout(r, 20));
    const host = { decode: async () => { await new Promise((r) => setTimeout(r, 40)); if (!w.live.has(host)) throw new Error('addon host disposed'); return 'ok'; }, dispose: async () => { w.live.delete(host); } };
    w.live.add(host);
    return host;
  };
  return w;
};
const model = (id) => ctx({ modelId: id, args: [`--nemo-ctc-model=/m/${id}.onnx`, '--tokens=/m/tokens.txt', '/tmp/in.wav'] });

test('switching models while one is still loading leaves one host, not an orphan', async () => {
  const w = slowWorld();
  const pool = mk(w);
  await Promise.all([pool.prewarm(model('a')), pool.prewarm(model('b'))]);
  assert.equal(w.live.size, 1, 'no orphaned engine process');
  assert.equal(pool.stateFor('b').persistent, true);
  await pool.dispose();
  assert.equal(w.live.size, 0);
});

test('switching models during a decode does not kill it', async () => {
  const w = slowWorld();
  const pool = mk(w);
  await pool.prewarm(model('a'));
  const decoding = pool.transcribe(tmpWav(), model('a'));
  await new Promise((r) => setTimeout(r, 5));
  const switched = pool.prewarm(model('b'));
  const result = await decoding;
  assert.equal(result.success, true, result.error);
  await switched;
  assert.equal(pool.stateFor('b').persistent, true);
  assert.equal(w.live.size, 1);
});
