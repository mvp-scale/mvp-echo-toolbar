// EngineManager <-> persistent host: the host is tried first for CPU dispatch, any non-answer
// falls through to the adapter's spawn-per-call path, and the temp files are still cleaned.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
// Isolated temp dir: leak checks must not see other test files (run in parallel).
process.env.TMPDIR = process.env.TEMP = process.env.TMP = fs.mkdtempSync(path.join(os.tmpdir(), "ph-iso-"));
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'ph-eng-'));
const electronId = require.resolve('electron');
require.cache[electronId] = { id: electronId, filename: electronId, loaded: true,
  exports: { app: { getPath: () => userData, getVersion: () => '9.9.9', isPackaged: false }, ipcMain: { handle() {} }, net: {} } };
const { EngineManager } = require('../app/stt/engine-manager');

function rig({ hostResult }) {
  const m = new EngineManager();
  const calls = { host: 0, adapter: 0, convert: 0 };
  const a = m.localSidecarAdapter;
  a._ensureActiveModel = () => {};
  a._target = () => ({ row: { id: 'x' }, loader: { runtime: true, name: 'sherpa-transducer', buildArgs: ({ audioPath }) => ({ ok: true, args: ['--encoder=/e', '--num-threads=2', audioPath] }) } });
  a._filesFor = () => []; a._threadsFor = () => 2; a._runDir = () => '/m';
  a.modelManager = { getBinaryPath: () => '/bin/sherpa', isModelDownloaded: () => true };
  a.transcribe = async () => { calls.adapter++; return { text: 'from spawn', processingTime: 1, engine: 'local-cpu (x)', model: 'x', language: 'en' }; };
  m.persistentHost = { transcribe: async () => { calls.host++; return hostResult(); }, prewarm: async () => true, dispose: async () => {} };
  m._adapterForModel = () => a;
  m._needsWavConversion = () => true;
  m._convertWebmToWav = async (_i, o) => { calls.convert++; fs.writeFileSync(o, 'wav'); };
  m._notifyPopup = () => {};
  return { m, calls };
}
const tmpFiles = () => fs.readdirSync(os.tmpdir()).filter((f) => f.startsWith('mvp-echo-audio-'));

test('the host answers: the adapter is not spawned', async () => {
  const { m, calls } = rig({ hostResult: () => ({ success: true, text: 'from host', processingTime: 5 }) });
  const r = await m.processAudio(new Uint8Array([1, 2, 3]), { model: 'x' });
  assert.equal(r.success, true); assert.equal(r.text, 'from host');
  assert.equal(calls.host, 1); assert.equal(calls.adapter, 0);
});

test('the host declines: spawn-per-call answers, and the temp files are gone', async () => {
  const before = tmpFiles().length;
  const { m, calls } = rig({ hostResult: () => ({ success: false, fallback: true, error: 'x' }) });
  const r = await m.processAudio(new Uint8Array([1, 2, 3]), { model: 'x' });
  assert.equal(r.text, 'from spawn'); assert.equal(calls.adapter, 1);
  assert.equal(tmpFiles().length, before, 'temp file leak');
});

test('the host throws: still falls back', async () => {
  const { m, calls } = rig({ hostResult: () => { throw new Error('boom'); } });
  const r = await m.processAudio(new Uint8Array([1, 2, 3]), { model: 'x' });
  assert.equal(r.text, 'from spawn'); assert.equal(calls.adapter, 1);
});

test('a WebGPU dispatch never touches the host', async () => {
  const { m, calls } = rig({ hostResult: () => ({ success: true, text: 'h' }) });
  m._adapterForModel = () => m.webgpuAdapter;
  m._needsWavConversion = () => false;
  m.webgpuAdapter.transcribe = async () => ({ text: 'gpu', processingTime: 1, engine: 'webgpu', model: 'g' });
  const r = await m.processAudio(new Uint8Array([1]), { model: 'g' });
  assert.equal(r.text, 'gpu'); assert.equal(calls.host, 0);
});

test('live chunk: the resident host answers first; the model is not spawned per chunk', async () => {
  const { m, calls } = rig({ hostResult: () => ({ success: true, text: 'from host', processingTime: 5 }) });
  const r = await m.processPcm(new Float32Array(16000).fill(0.1), { model: 'x' });
  assert.equal(r.success, true); assert.equal(r.text, 'from host');
  assert.equal(calls.host, 1); assert.equal(calls.adapter, 0);
});

test('live chunk: the host declines, spawn-per-call answers', async () => {
  const { m, calls } = rig({ hostResult: () => ({ success: false, fallback: true, error: 'x' }) });
  const r = await m.processPcm(new Float32Array(16000).fill(0.1), { model: 'x' });
  assert.equal(r.text, 'from spawn'); assert.equal(calls.adapter, 1);
});

test('a speechGate row is never hosted: the gate sits on the loader', async () => {
  const { m, calls } = rig({ hostResult: () => ({ success: true, text: 'from host', processingTime: 5 }) });
  const t = m.localSidecarAdapter._target();
  m.localSidecarAdapter._target = () => ({ ...t, row: { id: 'x', speechGate: true } });
  await m.processPcm(new Float32Array(16000).fill(0.1), { model: 'x' });
  assert.equal(calls.host, 0); assert.equal(calls.adapter, 1);
});
