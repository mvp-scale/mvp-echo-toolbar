// Lane Q: the Whistle CPU row (cactus loader) is gated by speech-gate.js; the load proof (ctx.loadProof) is not.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { PassThrough } = require('stream');
const { installElectronStub, silenceLogger } = require('../testkit/electron-stub');
installElectronStub(); silenceLogger();
const cactus = require('../app/stt/adapters/loaders').getLoader('cactus'); // the gate sits on the loader table
const registry = require('../app/stt/model-registry');

function wav(pcm) {
  const b = Buffer.alloc(44 + pcm.length * 2);
  b.write('RIFF', 0); b.writeUInt32LE(36 + pcm.length * 2, 4); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(16000, 24); b.writeUInt32LE(32000, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34);
  b.write('data', 36); b.writeUInt32LE(pcm.length * 2, 40);
  pcm.forEach((v, i) => b.writeInt16LE(Math.round(v * 32767), 44 + i * 2));
  return b;
}
function spawner(calls) {
  return () => { calls.n++; const c = new EventEmitter(); c.stdout = new PassThrough(); c.stderr = new PassThrough(); c.pid = 1; c.kill = () => {};
    setImmediate(() => { c.stdout.write('{"text":"hello there"}\n'); setImmediate(() => { c.emit('exit', 0); c.emit('close', 0, null); }); }); return c; };
}
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'q-gate-'));
const quiet = path.join(dir, 'quiet.wav'); const loud = path.join(dir, 'loud.wav');
fs.writeFileSync(quiet, wav(new Float32Array(48000).map((_, i) => 0.004 * Math.sin(i / 3))));
fs.writeFileSync(loud, wav(new Float32Array(48000).map((_, i) => 0.2 * Math.sin(i / 3))));
const ctx = (extra) => ({ row: registry.get('local-whistle'), files: [{ arg: '--model', path: '/m/w.cact' }], cactusPath: '/bin/cactus.exe', ...extra });

test('Whistle CPU: non-speech audio is not decoded (empty text, reason "no speech")', async () => {
  const calls = { n: 0 };
  const r = await cactus.transcribe(quiet, ctx({ spawnImpl: spawner(calls) }));
  assert.deepStrictEqual([r.success, r.text, r.reason, calls.n], [true, '', 'no speech', 0]);
});
test('Whistle CPU: speech is decoded', async () => {
  const calls = { n: 0 };
  const r = await cactus.transcribe(loud, ctx({ spawnImpl: spawner(calls) }));
  assert.deepStrictEqual([r.success, r.text, calls.n], [true, 'hello there', 1]);
});
test('Whistle CPU: the load proof runs the model even on silence', async () => {
  const calls = { n: 0 };
  await cactus.transcribe(quiet, ctx({ spawnImpl: spawner(calls), loadProof: true }));
  assert.strictEqual(calls.n, 1);
});
test('the adapter load proof passes loadProof:true to the loader', () => {
  assert.match(fs.readFileSync(path.join(__dirname, '../app/stt/adapters/local-sidecar-adapter.js'), 'utf8'), /loadProof: true/);
});

test('speechGate is a registry flag on the Whistle and Cohere rows, and only there', () => {
  assert.deepStrictEqual(registry.list().filter((r) => r.speechGate === true).map((r) => r.id).sort(),
    ['local-cohere-nano', 'local-whistle', 'webgpu-cohere-nano', 'webgpu-whistle', 'webgpu-whistle-gpu']);
});
test('Cohere CPU: non-speech audio never reaches the model', async () => {
  const cohere = require('../app/stt/adapters/loaders').getLoader('cohere-ort');
  const r = await cohere.transcribe(quiet, { row: registry.get('local-cohere-nano'), files: [] });
  assert.deepStrictEqual([r.success, r.text, r.reason], [true, '', 'no speech']);
});
test('the GPU spec carries the flag to the capture window', () => {
  const { buildLoadSpec } = require('../app/stt/adapters/loaders/webgpu-specs');
  for (const [id, want] of [['webgpu-whistle-gpu', true], ['webgpu-parakeet-0.6b', undefined]]) {
    const row = registry.get(id);
    const built = buildLoadSpec(row, row.defaultVariant, registry.filesFor(id, row.defaultVariant), (f) => 'x://' + f.store);
    assert.strictEqual(built.spec && built.spec.speechGate, want, id);
  }
});
