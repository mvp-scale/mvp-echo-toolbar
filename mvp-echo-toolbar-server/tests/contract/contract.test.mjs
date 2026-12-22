/**
 * Contract test: the toolbar's real RemoteAdapter against the server, plus eval-models WER vs the registry.
 *
 * Env: ECHO_SERVER_URL (base URL, e.g. http://127.0.0.1:8000; unset = built-in stub server)
 *      ECHO_API_KEY (bearer key) and ECHO_KEYS_ENFORCED=1 (server has keys on: also test 401s)
 *      ECHO_MODEL (expected loaded model id; default = whatever /health says)
 *      ECHO_FIXTURES (default <server>/.cache/fixtures; make with make_fixtures.py)
 *      ECHO_STUB_KEY (stub mode only: make the stub enforce this key)
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const SERVER_DIR = resolve(here, '..', '..');
const TOOLBAR = resolve(SERVER_DIR, '..', 'mvp-echo-toolbar');
const FIX = process.env.ECHO_FIXTURES || join(SERVER_DIR, '.cache', 'fixtures');
const require = createRequire(import.meta.url);

const { installElectronStub, silenceLogger } = require(join(TOOLBAR, 'testkit', 'electron-stub.js'));
installElectronStub();
silenceLogger();
const RemoteAdapter = require(join(TOOLBAR, 'app', 'stt', 'adapters', 'remote-adapter.js'));
const { engineForModel } = require(join(TOOLBAR, 'app', 'stt', 'engine-state.js'));
const E = await import(pathToFileURL(join(TOOLBAR, 'scripts', 'eval-models.mjs')).href);
const { startStub } = await import('./stub-server.mjs');

let stub = null;
let URL_BASE = (process.env.ECHO_SERVER_URL || '').replace(/\/$/, '');
let API_KEY = process.env.ECHO_API_KEY || '';
let ENFORCED = process.env.ECHO_KEYS_ENFORCED === '1';
let MODEL = process.env.ECHO_MODEL || '';
const registry = JSON.parse(readFileSync(join(TOOLBAR, 'app', 'stt', 'model-registry.json'), 'utf8'));
const refText = readFileSync(join(FIX, 'ref.txt'), 'utf8');

function adapter(apiKey = API_KEY) {
  const a = new RemoteAdapter();
  a.endpointUrl = `${URL_BASE}/v1/audio/transcriptions`;
  a.apiKey = apiKey || null;
  a.isConfigured = true;
  a.retryBaseDelayMs = 50;
  return a;
}
const wavOpts = (file) => ({ filename: file, contentType: 'audio/wav' });
const werOf = (ref, hyp) => E.wer(E.normalise(ref), E.normalise(hyp));

before(async () => {
  if (!URL_BASE) {
    stub = await startStub({ key: process.env.ECHO_STUB_KEY || '' });
    URL_BASE = stub.url;
    if (process.env.ECHO_STUB_KEY) { API_KEY = process.env.ECHO_STUB_KEY; ENFORCED = true; }
    console.log(`# no ECHO_SERVER_URL: using the built-in stub at ${URL_BASE}`);
  }
  if (!MODEL) MODEL = (await adapter().getHealth()).model || '';
});
after(() => stub?.close());

describe('toolbar contract', () => {
  test('health: loaded, with the engine block', async () => {
    const h = await adapter().getHealth();
    assert.strictEqual(h.state, 'loaded');
    assert.strictEqual(h.extra.server.engine.state, 'loaded');
    assert.ok(h.model, 'health names the loaded model');
    if (process.env.ECHO_MODEL) assert.strictEqual(h.model, process.env.ECHO_MODEL);
  });

  test('listModels: exactly one model, active, group gpu', async () => {
    const models = await adapter().listModels();
    assert.strictEqual(models.length, 1);
    assert.strictEqual(models[0].state, 'loaded');
    assert.strictEqual(models[0].group, 'gpu');
    // The toolbar routes by id: a 'local-' or 'webgpu-' id would run on the PC, not here.
    assert.strictEqual(engineForModel(models[0].id), 'remote', `${models[0].id} would not be sent to the server`);
    assert.ok(models[0].label && !/server/i.test(models[0].label), models[0].label);   // the toolbar adds where it runs
  });

  test('switchModel: the server has no switch route, the toolbar reads "unsupported"', async () => {
    await assert.rejects(adapter().switchModel('anything'), (e) => e.unsupported === true);
  });

  test('ref.wav: WER 0', async () => {
    const r = await adapter().transcribe(join(FIX, 'ref.wav'), wavOpts('ref.wav'));
    assert.strictEqual(werOf(refText, r.text), 0, r.text);
    assert.ok(Math.abs(r.duration - 6.6) < 0.3, `duration ${r.duration}`);
  });

  test('ref.webm (the way the toolbar records): WER 0', async () => {
    const r = await adapter().transcribe(join(FIX, 'ref.webm'));
    assert.strictEqual(werOf(refText, r.text), 0, r.text);
  });

  test('a model name the server does not know is still answered by the loaded model', async () => {
    const r = await adapter().transcribe(join(FIX, 'ref.wav'), { ...wavOpts('ref.wav'), model: 'gpu-english' });
    assert.strictEqual(werOf(refText, r.text), 0);
  });

  test('live typing: short clips one after another all get an answer', async () => {
    const names = Array.from({ length: 8 }, (_, i) => `live-${String(i).padStart(2, '0')}.wav`);
    const a = adapter();
    const times = []; let nonEmpty = 0;
    for (const n of names) {
      const t0 = Date.now();
      const r = await a.transcribe(join(FIX, 'live', n), wavOpts(n));
      times.push(Date.now() - t0);
      assert.strictEqual(typeof r.text, 'string');
      if (r.text.length > 0) nonEmpty++;
    }
    times.sort((x, y) => x - y);
    console.log(`# live typing: ${nonEmpty}/${names.length} clips with text, median ${times[times.length >> 1]} ms, slowest ${times.at(-1)} ms`);
    assert.ok(nonEmpty >= 6, `only ${nonEmpty} of ${names.length} clips had text`);
  });

  test('keys: /health is open; every other route needs the key', { skip: !ENFORCED && process.env.ECHO_KEYS_ENFORCED !== '1' && !process.env.ECHO_STUB_KEY }, async () => {
    assert.strictEqual((await fetch(`${URL_BASE}/health`)).status, 200);
    const noKey = await fetch(`${URL_BASE}/v1/models`);
    assert.strictEqual(noKey.status, 401);
    assert.deepStrictEqual(await noKey.json(), { error: 'Invalid or missing API key' });
    assert.strictEqual((await fetch(`${URL_BASE}/v1/models`, { headers: { Authorization: 'Bearer wrong-key' } })).status, 401);
    await assert.rejects(adapter('wrong-key').transcribe(join(FIX, 'ref.wav'), wavOpts('ref.wav')), /401/);
    assert.strictEqual((await adapter('wrong-key').isAvailable()).available, false);
    assert.strictEqual((await adapter().isAvailable()).available, true);
  });

  test('eval-models with a transcriber that POSTs to the server: WER <= the registry WER', async () => {
    process.env.ECHO_SERVER_URL = URL_BASE;
    if (API_KEY) process.env.ECHO_API_KEY = API_KEY;
    const manifest = E.loadManifest(join(FIX, 'eval-manifest.json'));
    const { default: transcribe } = await import('./eval-transcriber.mjs');
    const { rows } = await E.runEval({ manifest, models: [MODEL], transcribe, commit: 'contract' });
    assert.strictEqual(rows[0].status, 'ok');
    const row = registry.models.find((m) => m.id === MODEL);
    const bar = row?.evidence?.wer ?? 0; // no evidence (Phonon, stub) = same bar as the others: 0 on ref.wav
    console.log(`# eval-models: server WER ${rows[0].wer_norm}, registry WER ${bar} (${MODEL})`);
    assert.ok(Number(rows[0].wer_norm) <= bar, `server ${rows[0].wer_norm} > registry ${bar}`);
  });
});
