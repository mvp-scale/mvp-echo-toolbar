// Persistent CPU host (Lane A): pure parts, pool behaviour with a fake server and fake
// WebSocket, fallback, no temp-file leaks, no dictated text in logs. No real model needed.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
// Isolated temp dir: leak checks must not see other test files (run in parallel).
process.env.TMPDIR = process.env.TEMP = process.env.TMP = fs.mkdtempSync(path.join(os.tmpdir(), "ph-iso-"));
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const ph = require('../app/stt/persistent-host');
const { encodeWav16 } = require('../app/stt/wav-encode');

const SECRET = 'zebra dictated words';
const tmpWav = (n = 1600) => {
  const p = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ph-test-')), 'a.wav');
  const pcm = new Float32Array(n).fill(0.25);
  fs.writeFileSync(p, encodeWav16(pcm, 16000));
  return p;
};

test('decodeWav16 returns float samples and the rate; refuses non-PCM16', () => {
  const p = tmpWav(100);
  const w = ph.decodeWav16(fs.readFileSync(p));
  assert.equal(w.sampleRate, 16000);
  assert.equal(w.samples.length, 100);
  assert.ok(Math.abs(w.samples[0] - 0.25) < 1e-3);
  assert.throws(() => ph.decodeWav16(Buffer.from('not a wav at all, nope nope nope nope nope')), /wav/i);
});

test('frame = int32 rate, int32 byte count, float32 samples (little endian)', () => {
  const f = ph.buildFrame(new Float32Array([0.5, -0.5]), 16000);
  assert.equal(f.readInt32LE(0), 16000);
  assert.equal(f.readInt32LE(4), 8);
  assert.equal(f.readFloatLE(8), 0.5);
  assert.equal(f.length, 16);
});

test('server args: loader args minus the wav, --num-threads becomes --num-work-threads, port and silent log added', () => {
  const a = ph.serverArgs(['--encoder=/m/e.onnx', '--model-type=nemo_transducer', '--num-threads=4', '/tmp/x.wav'], { port: 4711, logFile: '/dev/null' });
  assert.deepEqual(a, ['--encoder=/m/e.onnx', '--model-type=nemo_transducer', '--num-work-threads=4', '--port=4711', '--log-file=/dev/null']);
});

test('serverPathFor sits beside the sherpa exe; absent file = null', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ph-bin-'));
  const exe = path.join(dir, 'MVP-Echo CPU Engine (sherpa-onnx).exe');
  assert.equal(ph.serverPathFor(exe, 'win32'), null);
  fs.writeFileSync(path.join(dir, 'sherpa-onnx-offline-websocket-server.exe'), '');
  assert.equal(ph.serverPathFor(exe, 'win32'), path.join(dir, 'sherpa-onnx-offline-websocket-server.exe'));
});

// ---- fakes -------------------------------------------------------------
function fakeWorld({ failSend = false, noListen = false } = {}) {
  const w = { spawns: 0, kills: 0, sent: 0, children: [] };
  w.spawnImpl = () => {
    w.spawns++;
    const c = new EventEmitter();
    c.pid = 1000 + w.spawns; c.stdout = new EventEmitter(); c.stderr = new EventEmitter();
    c.stdout.setEncoding = () => {}; c.stderr.setEncoding = () => {};
    c.kill = () => { w.kills++; setImmediate(() => { c.emit('exit', null, 'SIGTERM'); c.emit('close', null, 'SIGTERM'); }); return true; };
    w.children.push(c);
    return c;
  };
  w.waitListening = async () => { if (noListen) throw new Error('server never listened'); };
  w.WebSocketImpl = class {
    constructor() { this.readyState = 0; setImmediate(() => { this.readyState = 1; this.onopen && this.onopen({}); }); }
    send(data) {
      if (data === 'Done') { setImmediate(() => this.onclose && this.onclose({})); return; }
      w.sent++;
      if (failSend) { setImmediate(() => this.onerror && this.onerror({ message: 'boom' })); return; }
      setImmediate(() => this.onmessage && this.onmessage({ data: JSON.stringify({ text: SECRET, segment: 0 }) }));
    }
    close() { this.onclose && this.onclose({}); }
  };
  return w;
}
const mkPool = (w, extra = {}) => new ph.PersistentHostPool({
  spawnImpl: w.spawnImpl, WebSocketImpl: w.WebSocketImpl, waitListening: w.waitListening,
  backend: 'websocket', pickPort: async () => 5555, log: extra.log || (() => {}), serverPath: '/bin/srv', ...extra,
});
const ctx = (over = {}) => ({
  modelId: 'm1', loaderName: 'sherpa-transducer', binaryPath: '/bin/sherpa-onnx-offline',
  args: ['--encoder=/m/e.onnx', '--num-threads=2', '/tmp/in.wav'], cwd: '/m', ...over,
});

test('second call reuses the resident server (one spawn, two answers)', async () => {
  const w = fakeWorld(); const pool = mkPool(w); const wav = tmpWav();
  const a = await pool.transcribe(wav, ctx()); const b = await pool.transcribe(wav, ctx());
  assert.equal(a.success, true); assert.equal(b.success, true);
  assert.equal(a.text, SECRET);
  assert.equal(w.spawns, 1);
  assert.equal(w.sent, 2);
  await pool.dispose();
  assert.equal(w.kills, 1);
});

test('switching model stops the previous server (one resident model)', async () => {
  const w = fakeWorld(); const pool = mkPool(w); const wav = tmpWav();
  await pool.transcribe(wav, ctx({ modelId: 'm1' }));
  await pool.transcribe(wav, ctx({ modelId: 'm2' }));
  assert.equal(w.spawns, 2); assert.equal(w.kills, 1);
  await pool.dispose();
});

test('cactus (no audio server in the runner) is declined, never spawned', async () => {
  const w = fakeWorld(); const pool = mkPool(w);
  const r = await pool.transcribe(tmpWav(), ctx({ loaderName: 'cactus' }));
  assert.equal(r.success, false); assert.equal(r.fallback, true); assert.equal(w.spawns, 0);
});

test('no server exe beside the sherpa exe = decline (fallback to spawn-per-call)', async () => {
  const w = fakeWorld(); const pool = mkPool(w, { serverPath: null });
  const r = await pool.transcribe(tmpWav(), ctx({ binaryPath: path.join(os.tmpdir(), 'nope', 'x.exe') }));
  assert.equal(r.fallback, true); assert.equal(w.spawns, 0);
});

test('a failed call falls back, kills the server, and backs off instead of respawning at once', async () => {
  const w = fakeWorld({ failSend: true }); const pool = mkPool(w, { cooldownMs: 60000 }); const wav = tmpWav();
  const r = await pool.transcribe(wav, ctx());
  assert.equal(r.success, false); assert.equal(r.fallback, true);
  assert.equal(w.kills, 1);
  const r2 = await pool.transcribe(wav, ctx());
  assert.equal(r2.fallback, true); assert.equal(w.spawns, 1, 'cooldown: no respawn');
  await pool.dispose();
});

test('server that never listens falls back and is killed', async () => {
  const w = fakeWorld({ noListen: true }); const pool = mkPool(w);
  const r = await pool.transcribe(tmpWav(), ctx());
  assert.equal(r.fallback, true); assert.equal(w.kills, 1);
});

test('off switch declines everything', async () => {
  const w = fakeWorld(); const pool = mkPool(w, { enabled: false });
  const r = await pool.transcribe(tmpWav(), ctx());
  assert.equal(r.fallback, true); assert.equal(w.spawns, 0);
});

test('no temp files are created, and no dictated text reaches the log', async () => {
  const before = new Set(fs.readdirSync(os.tmpdir()));
  const lines = []; const w = fakeWorld(); const pool = mkPool(w, { log: (...a) => lines.push(a.join(' ')) });
  const wav = tmpWav(); const dir = path.dirname(wav);
  await pool.transcribe(wav, ctx()); await pool.transcribe(wav, ctx()); await pool.dispose();
  const after = fs.readdirSync(os.tmpdir()).filter((f) => !before.has(f));
  assert.deepEqual(after.filter((f) => path.join(os.tmpdir(), f) !== dir), []);
  assert.ok(lines.length > 0);
  assert.ok(!lines.join('\n').includes('zebra'), 'dictated text leaked into the log');
});
