/**
 * Live transcribe, main side (app/main/live-ipc.js and EngineManager.processPcm):
 * input validation, the WAV the engine path receives, routing by model id, temp
 * file cleanup, structured refusals, sizes-only logs, and live:update to the popup.
 */
const { test, describe, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

// A private temp dir for this file: the temp-file checks below count files in os.tmpdir(), and other
// test files run in parallel against the shared OS temp dir. os.tmpdir() reads TMPDIR (POSIX) and
// TEMP/TMP (Windows) at call time, so the engine writes its chunk WAVs here.
const ownTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mvp-live-ipc-test-'));
process.env.TMPDIR = ownTmp; process.env.TEMP = ownTmp; process.env.TMP = ownTmp;
after(() => fs.rmSync(ownTmp, { recursive: true, force: true }));

const { installElectronStub } = require('../testkit/electron-stub');
installElectronStub();

// One shared log sink: the real logger writes to a file; the tests read what it was given.
const logged = [];
{
  const id = require.resolve('../app/main/logger');
  require.cache[id] = { id, filename: id, loaded: true, exports: { log: (...a) => logged.push(a.map(String).join(' ')) } };
}

const { EngineManager } = require('../app/stt/engine-manager');
const { createLiveIpc, validateChunk, TERMINAL_CODES } = require('../app/main/live-ipc');
const shipped = require('../app/stt/model-registry');

const SECRET = 'zebra quartz'; // a fixture phrase: it must never reach the log
const f32 = (n, v = 0.25) => new Float32Array(n).fill(v);
const buf = (n, v) => f32(n, v).buffer;
const localId = shipped.list().find((r) => r.engine === 'local' && r.bundled).id;
// A CPU row that cannot run in this build: unavailable, or on a loader with no runtime.
const localStubId = shipped.list().find((r) => r.engine === 'local' && (r.status === 'unavailable' || !shipped.LOADERS[r.loader].runtime)).id;
const gpuId = shipped.list().find((r) => r.engine === 'webgpu').id;
assert.strictEqual(path.resolve(os.tmpdir()), path.resolve(ownTmp), 'the private temp dir is the one the engine uses');
const liveTmp = () => fs.readdirSync(os.tmpdir()).filter((f) => f.startsWith('mvp-echo-audio-live-'));

/** An EngineManager whose adapters are recorders: the engine path, with no sidecar or server. */
function engineWith({ local, remote } = {}) {
  const m = new EngineManager();
  const calls = [];
  m.localSidecarAdapter = local || {
    transcribe: async (p, o) => { calls.push({ adapter: 'local', path: p, wav: fs.readFileSync(p), o }); return { text: SECRET, processingTime: 5 }; },
  };
  m.remoteAdapter = remote || {
    isConfigured: true,
    transcribe: async (p, o) => { calls.push({ adapter: 'remote', path: p, wav: fs.readFileSync(p), o }); return { text: SECRET, processingTime: 7 }; },
  };
  m.activeAdapter = m.localSidecarAdapter;
  return { m, calls };
}

function liveWith(engine, extra = {}) {
  const popup = { sent: [], shown: 0, created: 0, live: [] };
  const ipc = createLiveIpc({
    engine,
    ensurePopup: async () => ({ ok: true, created: popup.created++ === 0 }),
    showPopupInactive: () => { popup.shown++; },
    sendToPopup: (c, d) => popup.sent.push([c, d]),
    setLiveActive: (a) => popup.live.push(a),
    log: (l) => logged.push(l),
    ...extra,
  });
  return { ipc, popup };
}

describe('live:transcribe-chunk validation', () => {
  const { m } = engineWith();
  const { ipc } = liveWith(m);
  const bad = async (b, o, re) => {
    const r = await ipc.transcribeChunk({}, b, o);
    assert.strictEqual(r.success, false);
    assert.strictEqual(r.code, 'bad-input');
    assert.strictEqual(r.terminal, true);
    assert.match(r.error, re);
  };

  test('not float32 (wrong type, ragged length), empty, or too long', async () => {
    await bad('audio', {}, /ArrayBuffer/);
    await bad(new Uint8Array(16), {}, /ArrayBuffer/);
    await bad(new ArrayBuffer(7), {}, /multiple of 4/);
    await bad(new ArrayBuffer(0), {}, /no audio/);
    await bad(buf(610 * 16000 + 1), {}, /longer than 610/);
  });

  test('a rate other than 16000, a bad model, language or seq', async () => {
    await bad(buf(100), { rate: 48000 }, /16000/);
    await bad(buf(100), { model: 5 }, /model/);
    await bad(buf(100), { model: 'x'.repeat(201) }, /model/);
    await bad(buf(100), { language: 7 }, /language/);
    await bad(buf(100), { seq: -1 }, /seq/);
    await bad(buf(100), [], /options/);
  });

  test('exactly 610 s and a Float32Array pass validation', () => {
    assert.strictEqual(validateChunk(buf(610 * 16000), { rate: 16000 }).ok, true);
    assert.strictEqual(validateChunk(f32(100), undefined).ok, true);
  });

  test('every refusal code the renderer may see is terminal; run failures are not', async () => {
    for (const c of ['loader-unavailable', 'model-unavailable', 'not-installed', 'live-unsupported', 'bad-input']) {
      assert.ok(TERMINAL_CODES.has(c), c);
    }
    const eng = { processPcm: async () => ({ success: false, error: 'timed out', code: 'timeout' }) };
    const r = await liveWith(eng).ipc.transcribeChunk({}, buf(100), { model: localId });
    assert.deepStrictEqual([r.success, r.terminal, r.code], [false, false, 'timeout']);
    const none = { processPcm: async () => ({ success: false, error: 'boom' }) };
    assert.strictEqual((await liveWith(none).ipc.transcribeChunk({}, buf(100), { model: localId })).terminal, false);
  });
});

describe('the engine path: PCM to WAV to the adapter that runs the model', () => {
  test('CPU model: a 16-bit mono 16 kHz WAV reaches the sidecar adapter; the temp file is gone after', async () => {
    const before = liveTmp().length;
    const { m, calls } = engineWith();
    const { ipc } = liveWith(m);
    const r = await ipc.transcribeChunk({}, buf(1600, 0.5), { model: localId, language: 'en', seq: 3 });
    assert.deepStrictEqual([r.success, r.text], [true, SECRET]);
    assert.strictEqual(r.processingTime, 5);
    assert.strictEqual(calls.length, 1);
    const [c] = calls;
    assert.strictEqual(c.adapter, 'local');
    assert.match(path.basename(c.path), /^mvp-echo-audio-live-.*\.wav$/);
    assert.strictEqual(c.wav.toString('ascii', 0, 4), 'RIFF');
    assert.strictEqual(c.wav.readUInt16LE(22), 1, 'mono');
    assert.strictEqual(c.wav.readUInt32LE(24), 16000);
    assert.strictEqual(c.wav.readUInt16LE(34), 16);
    assert.strictEqual(c.wav.length, 44 + 1600 * 2);
    assert.strictEqual(c.wav.readInt16LE(44), 16383, '0.5 -> 16383: no gain, no filter');
    assert.deepStrictEqual([c.o.model, c.o.language], [localId, 'en']);
    assert.ok(!('filename' in c.o), 'only the remote adapter is told a file name');
    assert.ok(!fs.existsSync(c.path), 'temp file deleted');
    assert.strictEqual(liveTmp().length, before);
  });

  test('remote model: the adapter is told it is a WAV, not webm', async () => {
    const { m, calls } = engineWith();
    const r = await liveWith(m).ipc.transcribeChunk({}, buf(800), { model: 'some-hosted-model' });
    assert.strictEqual(r.success, true);
    assert.deepStrictEqual([calls[0].adapter, calls[0].o.filename, calls[0].o.contentType], ['remote', 'chunk.wav', 'audio/wav']);
    assert.ok(!fs.existsSync(calls[0].path));
  });

  test('a remote server that is not configured is a terminal, structured refusal', async () => {
    const { m, calls } = engineWith({ remote: { isConfigured: false, transcribe: async () => { throw new Error('unreached'); } } });
    const r = await liveWith(m).ipc.transcribeChunk({}, buf(800), { model: 'some-hosted-model' });
    assert.deepStrictEqual([r.success, r.code, r.terminal], [false, 'not-configured', true]);
    assert.strictEqual(calls.length, 0);
  });

  test('an adapter that throws: the temp file is still deleted, the failure is structured', async () => {
    const before = liveTmp().length;
    let seen;
    const { m } = engineWith({ local: { transcribe: async (p) => { seen = p; throw Object.assign(new Error('engine exploded'), { code: 'run-failed' }); } } });
    const r = await liveWith(m).ipc.transcribeChunk({}, buf(800), { model: localId });
    assert.deepStrictEqual([r.success, r.error, r.code, r.terminal], [false, 'engine exploded', 'run-failed', false]);
    assert.ok(seen && !fs.existsSync(seen));
    assert.strictEqual(liveTmp().length, before);
  });

  test('a stub loader answers loader-unavailable (or model-unavailable) and terminal; it never throws', async () => {
    const m = new EngineManager(); // the real sidecar adapter and registry
    const r = await liveWith(m).ipc.transcribeChunk({}, buf(800), { model: localStubId });
    assert.strictEqual(r.success, false);
    assert.ok(['loader-unavailable', 'model-unavailable'].includes(r.code), r.code);
    assert.strictEqual(r.terminal, true);
  });

  test('a WebGPU model is refused: it runs in the capture window', async () => {
    const { m, calls } = engineWith();
    const r = await liveWith(m).ipc.transcribeChunk({}, buf(800), { model: gpuId });
    assert.deepStrictEqual([r.success, r.code, r.terminal], [false, 'live-unsupported', true]);
    assert.strictEqual(calls.length, 0);
    // The engine itself refuses too, if asked directly.
    assert.strictEqual((await m.processPcm(f32(100), { model: gpuId })).code, 'live-unsupported');
  });

  test('a model whose row says it cannot stream gets the structured refusal, before any work', async () => {
    const { m, calls } = engineWith();
    const registry = { get: (id) => (id === localId ? { id, engine: 'local', live: 'none' } : null) };
    const r = await liveWith(m, { registry }).ipc.transcribeChunk({}, buf(800), { model: localId });
    assert.deepStrictEqual([r.success, r.code, r.terminal], [false, 'live-unsupported', true]);
    assert.strictEqual(calls.length, 0);
    const s = await liveWith(m, { registry }).ipc.support(localId);
    assert.deepStrictEqual([s.supported, s.mode], [false, 'none']);
  });

  test('lastTranscription is untouched by a chunk', async () => {
    const { m } = engineWith();
    m.lastTranscription = 'earlier dictation';
    await liveWith(m).ipc.transcribeChunk({}, buf(800), { model: localId });
    assert.strictEqual(m.lastTranscription, 'earlier dictation');
  });

  test('logs carry sizes only: the dictated text never reaches them', async () => {
    logged.length = 0;
    const { m } = engineWith();
    const { ipc } = liveWith(m);
    await ipc.transcribeChunk({}, buf(1600), { model: localId, seq: 9 });
    await ipc.transcribeChunk({}, buf(1600), { model: 'some-hosted-model', seq: 10 });
    await ipc.update({}, { active: true, committed: SECRET, tentative: SECRET, seq: 1 });
    await ipc.update({}, { active: false, committed: SECRET, tentative: '', seq: 2 });
    assert.ok(logged.some((l) => /live chunk 9: 1600 samples, 3244 bytes/.test(l)), logged.join('\n'));
    assert.ok(!logged.some((l) => l.includes('zebra') || l.includes('quartz')), 'dictated text in the log');
  });
});

describe('live:support', () => {
  test('a CPU and a remote model can; a WebGPU model is the capture window\'s business; a stub says why', async () => {
    const { ipc } = liveWith(new EngineManager());
    assert.deepStrictEqual(
      (({ supported, mode, engine }) => ({ supported, mode, engine }))(ipc.support(localId)),
      { supported: true, mode: 'text', engine: 'local' });
    assert.strictEqual(ipc.support('some-hosted-model').engine, 'remote');
    assert.strictEqual(ipc.support(gpuId).code, 'live-unsupported');
    const stub = ipc.support(localStubId);
    assert.strictEqual(stub.supported, false);
    assert.ok(['loader-unavailable', 'model-unavailable'].includes(stub.code));
  });

  test('the handler answers {success, ...} and refuses a non-string id', async () => {
    const handlers = new Map();
    const { ipc } = liveWith(new EngineManager());
    ipc.register({ handle: (c, fn) => handlers.set(c, fn) });
    assert.deepStrictEqual([...handlers.keys()].sort(), ['live:support', 'live:transcribe-chunk', 'live:update', 'recorded:capabilities']);
    const ok = await handlers.get('live:support')({}, localId);
    assert.strictEqual(ok.success, true);
    assert.strictEqual((await handlers.get('live:support')({}, 42)).success, false);
  });
});

describe('live:update', () => {
  test('the first active update shows the popup once, without focus; every update is forwarded', async () => {
    const { ipc, popup } = liveWith(new EngineManager());
    const a = { active: true, committed: 'a', tentative: 'b', seq: 1 };
    assert.deepStrictEqual(await ipc.update({}, a), { success: true });
    await ipc.update({}, { ...a, seq: 2 });
    await ipc.update({}, { ...a, seq: 3 });
    assert.strictEqual(popup.shown, 1, 'showInactive once per session');
    assert.deepStrictEqual(popup.live, [true], 'hide-on-blur suspended once');
    assert.deepStrictEqual(popup.sent.map(([c, d]) => [c, d.seq]), [['live:partial', 1], ['live:partial', 2], ['live:partial', 3]]);
    assert.deepStrictEqual(popup.sent[0][1], a);
    await ipc.update({}, { active: false, committed: 'ab', tentative: '', seq: 4 });
    assert.deepStrictEqual(popup.live, [true, false]);
    assert.strictEqual(popup.sent.at(-1)[1].active, false);
  });

  test('a second session shows the popup again', async () => {
    const { ipc, popup } = liveWith(new EngineManager(), { ensurePopup: async () => ({ ok: true, created: false }) });
    for (let i = 0; i < 2; i++) {
      await ipc.update({}, { active: true, committed: '', tentative: '', seq: 0 });
      await ipc.update({}, { active: false, committed: '', tentative: '', seq: 1 });
    }
    assert.strictEqual(popup.shown, 2);
  });

  test('a popup that cannot be built fails the update and leaves hide-on-blur alone', async () => {
    const { ipc, popup } = liveWith(new EngineManager(), { ensurePopup: async () => ({ ok: false, reason: 'timeout' }) });
    const r = await ipc.update({}, { active: true, committed: '', tentative: '', seq: 0 });
    assert.deepStrictEqual(r, { success: false, error: 'timeout' });
    assert.deepStrictEqual(popup.live, [true, false]);
    assert.strictEqual(popup.shown, 0);
  });

  test('invalid payloads are refused; a lost capture window ends the session', async () => {
    const { ipc, popup } = liveWith(new EngineManager());
    for (const bad of [null, 'x', [], { active: 'yes' }, { active: true, committed: 5 }, { active: true, seq: -1 }, { active: true, committed: 'x'.repeat(500001) }]) {
      assert.strictEqual((await ipc.update({}, bad)).success, false);
    }
    assert.strictEqual(popup.sent.length, 0);
    await ipc.update({}, { active: true, committed: '', tentative: '', seq: 0 });
    ipc.reset();
    assert.deepStrictEqual(popup.live, [true, false]);
  });

  test('quitting refuses everything', async () => {
    const { ipc } = liveWith(new EngineManager(), { isQuitting: () => true });
    assert.strictEqual((await ipc.update({}, { active: true, committed: '', tentative: '', seq: 0 })).success, false);
    assert.strictEqual((await ipc.transcribeChunk({}, buf(100), {})).success, false);
  });
});

test('GPU mode follows the loader capability: only word-timestamp models overlap chunks', () => {
  const { ipc } = liveWith(engineWith().m);
  assert.strictEqual(ipc.support('webgpu-parakeet-0.6b').mode, 'timestamps');
  for (const id of ['webgpu-cohere-nano', 'webgpu-whistle-gpu', 'webgpu-fluid-speech-mini']) assert.strictEqual(ipc.support(id).mode, 'text', id);
});
