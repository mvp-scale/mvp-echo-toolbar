/**
 * Break-it drills in the REAL app (same harness as app-e2e.test.mjs, run by `npm run app-check`).
 * The microphone is Chromium's fake device playing sample.wav; the CPU engine is the Linux sherpa
 * binary and its utility process. Each drill: the app recovers by itself, the user is told, and what
 * it promises to keep is kept. Run alone: node --test test/app-e2e/drills.test.mjs
 */
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import * as L from '../../scripts/app-check-lib.mjs';

const missing = L.prerequisites();
const SAMPLE = path.join(L.ROOT, 'test/app-e2e/sample.wav');
const FAKE_MIC = ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', `--use-file-for-fake-audio-capture=${SAMPLE}`];

describe('break-it drills: real app, fake microphone', { skip: missing.length ? `prerequisites missing: ${missing.join(', ')}` : false, timeout: 600000 }, () => {
  const ctx = {};
  let app;

  before(async () => {
    ctx.res = L.makeResources();
    if (!ctx.res) return;
    ctx.fh = await L.startFakeHost();
    app = await L.launchApp({
      modelBase: ctx.fh.base, binDir: ctx.res, electronArgs: FAKE_MIC,
      // Typing into another window is Windows only: here the live text goes to the clipboard alone.
      preseed: ({ userData }) => fs.writeFileSync(path.join(userData, 'app-config.json'), JSON.stringify({ liveTypingEnabled: false })),
    });
    await app.openPopup();
    await L.sleep(1200);
    // Keep hold of the live microphone tracks so a drill can take the device away.
    await app.capture.eval(HOOK_MIC);
  });
  after(async () => {
    if (app) await app.quit();
    if (ctx.fh) await ctx.fh.close();
    if (ctx.res) fs.rmSync(ctx.res, { recursive: true, force: true });
  });

  const HOOK_MIC = `(() => {
    const real = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    window.__tracks = [];
    navigator.mediaDevices.getUserMedia = async (c) => { const s = await real(c); window.__tracks.push(...s.getTracks()); return s; };
    window.__endMic = () => { const live = window.__tracks.filter((t) => t.readyState === 'live'); for (const t of live) { t.stop(); t.dispatchEvent(new Event('ended')); } return live.length; };
  })()`;

  const press = (key) => app.mainEval(`globalThis.__appCheck.press('${key}')`);
  const hook = async (expr) => JSON.parse(await app.mainEval(`JSON.stringify(globalThis.__appCheck.${expr})`));
  /** The log and tray from this point on. */
  const mark = async () => ({ log: app.log().length, tips: (await hook('tooltips()')).length, balloons: (await hook('balloons()')).length });
  const logSince = (m) => app.log().slice(m.log);
  const toldSince = async (m) => [...(await hook('tooltips()')).slice(m.tips), ...(await hook('balloons()')).slice(m.balloons)].join('\n');
  const inLog = (m, re, timeout = 30000) => L.waitFor(() => re.test(logSince(m)), { timeout, what: `${re} in the log` })
    .catch((e) => { throw new Error(`${e.message}\n${logSince(m).slice(-2500)}`); });
  const select = (id) => app.popup.eval(`window.electron.model.select(${JSON.stringify(id)})`);
  const selection = () => app.popup.eval('window.electron.model.selection()');
  const clipboard = () => app.mainEval('globalThis.__appCheck.clipboard()');
  const clearClipboard = () => app.popup.eval('window.electronAPI.copyToClipboard("nothing yet")');
  const DELIVERED = /✓ \d+ chars .* copied/;

  /** Press, talk for `ms`, and wait until the capture is really running. */
  async function record(ms = 3500) {
    const m = await mark();
    await press('Z');
    await inLog(m, /● live in/);
    await L.sleep(ms);
    return m;
  }
  /** A whole dictation that must end with text on the clipboard: the "still works" check. */
  async function dictationWorks(where) {
    await L.sleep(700); // main ignores a second press inside 500 ms
    await clearClipboard();
    const m = await record();
    await press('Z');
    await inLog(m, DELIVERED);
    assert.notStrictEqual(await clipboard(), 'nothing yet', `${where}: the text is on the clipboard`);
  }

  test('a dictation through the fake microphone delivers text (baseline)', async (t) => {
    if (!app) return t.skip('no Linux sherpa-onnx');
    await dictationWorks('baseline');
  });

  test('the microphone ends mid-recording: what was said is transcribed, the user is told, the next press records', async (t) => {
    if (!app) return t.skip('no Linux sherpa-onnx');
    await L.sleep(700);
    await clearClipboard();
    const m = await record(4000);
    assert.ok(await app.capture.eval('window.__endMic()') > 0, 'a live track was ended');
    await inLog(m, DELIVERED);
    assert.match(await toldSince(m), /Mic(rophone)? disconnected/i);
    assert.notStrictEqual(await clipboard(), 'nothing yet');
    await dictationWorks('after mic loss');
  });

  test('the microphone ends at once: the loss is said, the next press records', async (t) => {
    if (!app) return t.skip('no Linux sherpa-onnx');
    await L.sleep(700);
    const m = await record(200);
    await app.capture.eval('window.__endMic()');
    await inLog(m, /recording lost/);
    assert.match(await toldSince(m), /Microphone disconnected/);
    await dictationWorks('after early mic loss');
  });

  test('the CPU engine process is killed mid-dictation: the text still arrives, the next one too', async (t) => {
    if (!app) return t.skip('no Linux sherpa-onnx');
    await L.sleep(700);
    await clearClipboard();
    const m = await record();
    const pids = await hook("signalEngineProcess('SIGSTOP')"); // hang it, so the decode is surely in flight
    assert.ok(pids.length > 0, 'the engine process is resident');
    await press('Z');
    await L.sleep(1500);
    for (const pid of pids) process.kill(pid, 'SIGKILL');
    await inLog(m, DELIVERED, 60000);
    assert.match(logSince(m), /PersistentHost: .*using spawn-per-call/);
    assert.notStrictEqual(await clipboard(), 'nothing yet');
    await dictationWorks('after the engine died');
  });

  test('stop pressed twice quickly, and again while processing: one transcription, no new recording', async (t) => {
    if (!app) return t.skip('no Linux sherpa-onnx');
    await L.sleep(2500); // past the engine restart backoff
    await clearClipboard();
    const m = await record();
    await hook("signalEngineProcess('SIGSTOP')");
    await press('Z');
    await press('Z');
    await L.sleep(700);
    await press('Z'); // past main's debounce: the capture window itself must refuse it
    await L.sleep(500);
    await hook("signalEngineProcess('SIGCONT')");
    await inLog(m, DELIVERED, 60000);
    await L.sleep(1000);
    assert.strictEqual((logSince(m).match(/● live in/g) || []).length, 1, 'only one recording was started');
    assert.strictEqual((logSince(m).match(/✓ \d+ chars/g) || []).length, 1, 'delivered once');
    assert.match(await toldSince(m), /Still working/);
    await dictationWorks('after a double stop');
  });

  test('live pressed while recording is refused and said, and the dictation is untouched', async (t) => {
    if (!app) return t.skip('no Linux sherpa-onnx');
    await L.sleep(700);
    await clearClipboard();
    const m = await record();
    await press('X');
    await L.sleep(800);
    assert.match(await toldSince(m), /Dictation is recording/);
    await press('Z');
    await inLog(m, DELIVERED);
    assert.strictEqual((logSince(m).match(/● live in/g) || []).length, 1, 'no second capture');
    assert.notStrictEqual(await clipboard(), 'nothing yet');
  });

  test('the model is switched during a dictation and during live: the recording in flight is still delivered', async (t) => {
    if (!app) return t.skip('no Linux sherpa-onnx');
    const activate = async (id) => {
      assert.strictEqual((await select(id)).accepted, true, `${id} accepted`);
      await L.waitFor(async () => (await selection()).active.modelId === id, { timeout: 30000, what: `${id} active` });
    };
    await L.sleep(700);
    await clearClipboard();
    let m = await record();
    await activate('local-whistle');
    await press('Z');
    await inLog(m, DELIVERED, 60000);
    assert.notStrictEqual(await clipboard(), 'nothing yet');
    await activate('local-fast');

    await L.sleep(1500);
    await clearClipboard();
    m = await mark();
    await press('X');
    await inLog(m, /● live in/);
    await L.sleep(3000);
    await activate('local-whistle');
    await L.sleep(1000);
    await press('X');
    await inLog(m, /live: \d+ chars .* copied/, 60000);
    assert.notStrictEqual(await clipboard(), 'nothing yet');
    await activate('local-fast');
    await dictationWorks('after switching');
  });

  test('a model that fails to load: the old one stays, the reason is shown, dictation still works', async (t) => {
    if (!app) return t.skip('no Linux sherpa-onnx');
    const id = 'local-parakeet-redux'; // its scaled files are not ONNX, so sherpa refuses them
    assert.strictEqual((await select(id)).accepted, true);
    const sel = await L.waitFor(async () => {
      const s = await selection();
      return !s.pending && s.jobs?.[id]?.phase === 'failed' ? s : null;
    }, { timeout: 60000, what: 'the failed job' });
    assert.strictEqual(sel.active.modelId, 'local-fast');
    assert.ok(sel.jobs[id].reason, 'a reason for the row');
    await dictationWorks('after a failed load');
  });

  /** The stop's transcription fails both ways: the engine process is killed and the one-shot binary is gone. */
  async function stopWithBrokenEngine(key, m) {
    const bin = path.join(ctx.res, 'sherpa-onnx-bin', 'sherpa-onnx-offline');
    const pids = await hook("signalEngineProcess('SIGSTOP')");
    assert.ok(pids.length > 0, 'the engine process is resident');
    fs.renameSync(bin, `${bin}.gone`);
    try {
      await press(key);
      await L.sleep(1500);
      for (const pid of pids) process.kill(pid, 'SIGKILL');
      await L.waitFor(async () => /Recording kept: right-click to retry/.test(await toldSince(m)), { timeout: 60000, what: 'the kept message' });
    } finally {
      fs.renameSync(`${bin}.gone`, bin);
    }
  }
  async function retryDelivers() {
    await L.sleep(2500); // past the engine restart backoff
    await clearClipboard();
    const m = await mark();
    assert.ok(await hook("menuClick('Retry last recording')"), 'the tray offers the retry');
    await inLog(m, DELIVERED, 60000);
    assert.notStrictEqual(await clipboard(), 'nothing yet');
  }

  test('a dictation that cannot be transcribed is kept, said, and the tray retry delivers it', async (t) => {
    if (!app) return t.skip('no Linux sherpa-onnx');
    await dictationWorks('before');
    await L.sleep(700);
    const m = await record();
    await stopWithBrokenEngine('Z', m);
    await retryDelivers();
  });

  test('a short live session that cannot be transcribed is kept too, and retried', async (t) => {
    if (!app) return t.skip('no Linux sherpa-onnx');
    await L.sleep(2500);
    await dictationWorks('before');
    await L.sleep(700);
    const m = await mark();
    await press('X');
    await inLog(m, /● live in/);
    const bin = path.join(ctx.res, 'sherpa-onnx-bin', 'sherpa-onnx-offline');
    const pids = await hook("signalEngineProcess('SIGSTOP')");
    fs.renameSync(bin, `${bin}.gone`);
    try {
      await L.sleep(3000);
      await press('X');
      await L.sleep(1500);
      for (const pid of pids) process.kill(pid, 'SIGKILL');
      await L.waitFor(async () => /Recording kept: right-click to retry/.test(await toldSince(m)), { timeout: 60000, what: 'the kept message' });
    } finally {
      fs.renameSync(`${bin}.gone`, bin);
    }
    await retryDelivers();
  });

  test('the capture window crashes mid-recording: rebuilt by itself, the loss is said, the next press records', async (t) => {
    if (!app) return t.skip('no Linux sherpa-onnx');
    await L.sleep(700);
    const m = await record();
    assert.ok(await hook('crashCaptureWindow()'));
    await inLog(m, /recreating it/);
    app.capture.close();
    app.capture = await L.waitFor(() => app.target('index.html'), { what: 'the new capture window' });
    await L.waitFor(() => app.capture.eval("document.readyState === 'complete'"), { what: 'the new page' });
    assert.match(await toldSince(m), /recording was lost/i);
    await L.sleep(1500);
    await app.capture.eval(HOOK_MIC);
    await dictationWorks('after the crash');
  });
});
