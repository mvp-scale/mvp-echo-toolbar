/** Cues through the REAL CaptureApp. There is no mute: every cue is heard, even with an old muted config saved. */
import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert';
import { mountCaptureApp, settle } from '../testkit/capture-app-harness.mjs';

/** The first pitch of each cue names it. */
const CUE_BY_PITCH = { 523: 'live', 880: 'done', 660: 'warn', 220: 'refused', 392: 'nothing' };
const heard = [];
/** The cue engine keeps ONE context, so a cue is named by the first pitch each oscillator is given. */
class FakeAudioContext {
  currentTime = 0;
  state = 'running';
  destination = {};
  node() {
    const param = (isPitch) => ({
      value: 1,
      setValueAtTime: (v) => { if (isPitch && CUE_BY_PITCH[v]) heard.push(CUE_BY_PITCH[v]); },
      exponentialRampToValueAtTime() {},
    });
    return { connect() {}, disconnect() {}, start() {}, stop() {}, gain: param(false), frequency: param(true) };
  }
  createOscillator() { return this.node(); }
  createGain() { return this.node(); }
  createAnalyser() { return { ...this.node(), getFloatTimeDomainData() {} }; }
  addEventListener() {}
  resume() { return Promise.resolve(); }
}

let app;
afterEach(() => { app?.unmount(); app = undefined; });

/** A server model: the one path that still records webm. */
const SERVER = { rev: 1, engine: 'remote', modelId: 'server-model', status: 'unknown', gpu: 'ok' };

/** A user records on a server model and gets `reply` back. */
async function recording(reply, { copied = true } = {}) {
  app = await mountCaptureApp({
    api: {
      processAudio: async () => reply,
      copyToClipboard: async () => ({ success: copied }),
    },
  });
  globalThis.window.AudioContext = FakeAudioContext;
  heard.length = 0;
  app.audio.startRecording = async () => {};
  app.audio.stopRecording = async () => new ArrayBuffer(8);
  await app.engineState(SERVER);
  await app.toggle();
  app.audio.onCaptureReady(120);
}

/** Past the chirp: a notice is dropped while another cue is still playing. */
const stop = async () => {
  await new Promise((r) => setTimeout(r, 350));
  await app.toggle();
  await settle();
};
const SPOKEN = { success: true, text: 'words', processingTime: 5 };

describe('Cues have no mute', () => {
  test('the "talk now" chirp and the done sound are both heard', async () => {
    await recording(SPOKEN);
    assert.deepStrictEqual(heard, ['live']);
    await stop();
    assert.deepStrictEqual(heard, ['live', 'done']);
  });

  test('a muted mic is warned about, not told "talk now", and the recording icon is not replaced by Ready', async () => {
    await recording(SPOKEN);
    heard.length = 0;
    await new Promise((r) => setTimeout(r, 350));
    app.audio.onCaptureMuted();
    assert.deepStrictEqual(heard, ['warn']);
    assert.match(app.tray.at(-1).detail, /muted/i);
    app.audio.onCaptureReady(900);
    assert.strictEqual(app.tray.at(-1).state, 'recording');
  });

  test('"not copied" is heard', async () => {
    await recording(SPOKEN, { copied: false });
    await stop();
    assert.deepStrictEqual(heard, ['live', 'warn']);
  });

  test('"nothing heard" is heard', async () => {
    await recording({ success: true, text: '', processingTime: 5 });
    await stop();
    assert.deepStrictEqual(heard, ['live', 'nothing']);
  });

  test('a failed transcription is heard', async () => {
    await recording({ success: false, error: 'boom' });
    await stop();
    assert.deepStrictEqual(heard, ['live', 'warn']);
  });

  for (const [what, send] of [
    ['is shown', async () => ({ success: true })],
    ['cannot be shown', async () => ({ success: false, error: 'timed out' })],
    ['cannot be asked for', async () => { throw new Error('ipc'); }],
  ]) {
    test(`the countdown warning sounds once when the popup countdown ${what}`, async (t) => {
      t.mock.timers.enable({ apis: ['setInterval'] });
      app = await mountCaptureApp({ api: { sendCountdownUpdate: (d) => (d.active ? send() : Promise.resolve({ success: true })) } });
      globalThis.window.AudioContext = FakeAudioContext;
      app.audio.startRecording = async () => {};
      await app.engineState(SERVER);
      await app.toggle();
      heard.length = 0;
      t.mock.timers.tick(540_000);
      await settle();
      for (let i = 0; i < 5; i++) { t.mock.timers.tick(1000); await settle(); }
      assert.deepStrictEqual(heard, ['warn']);
      app.audio.stopRecording = async () => new ArrayBuffer(0);
      await app.toggle();
      await settle();
    });
  }
});
