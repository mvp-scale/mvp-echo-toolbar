/** Mute, through the REAL CaptureApp: which cues a muted user still hears. */
import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert';
import { mountCaptureApp, settle } from '../testkit/capture-app-harness.mjs';

const { subscribeSoundSettings } = await import('../app/renderer/app/audio/sound-volume.ts');

/** The first pitch of each cue names it. */
const CUE_BY_PITCH = { 523: 'live', 880: 'done', 660: 'warn', 220: 'refused', 392: 'nothing' };
const heard = [];
class FakeAudioContext {
  currentTime = 0;
  destination = {};
  named = false;
  node() {
    const param = () => ({
      value: 1,
      setValueAtTime: (v) => {
        if (!this.named && CUE_BY_PITCH[v]) { this.named = true; heard.push(CUE_BY_PITCH[v]); }
      },
      exponentialRampToValueAtTime() {},
    });
    return { connect() {}, start() {}, stop() {}, gain: param(), frequency: param() };
  }
  createOscillator() { return this.node(); }
  createGain() { return this.node(); }
  close() {}
}

let app;
afterEach(() => { app?.unmount(); app = undefined; });

const CPU = { rev: 1, engine: 'local', modelId: 'local-fast', status: 'unknown', gpu: 'ok' };

/** A muted user records on the CPU engine and gets `reply` back. */
async function mutedRecording(reply, { copied = true } = {}) {
  app = await mountCaptureApp({
    api: {
      processAudio: async () => reply,
      copyToClipboard: async () => ({ success: copied }),
    },
  });
  globalThis.window.AudioContext = FakeAudioContext;
  let push;
  subscribeSoundSettings({ electronAPI: { onSoundSettings: (fn) => { push = fn; } } });
  push({ soundVolume: 100, soundMuted: true });
  heard.length = 0;
  app.audio.startRecording = async () => {};
  app.audio.stopRecording = async () => new ArrayBuffer(8);
  await app.engineState(CPU);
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

describe('Mute', () => {
  test('the "talk now" chirp still plays, and only the done sound is silenced', async () => {
    await mutedRecording(SPOKEN);
    assert.deepStrictEqual(heard, ['live']);
    await stop();
    assert.deepStrictEqual(heard, ['live']);
  });

  test('"not copied" is still heard', async () => {
    await mutedRecording(SPOKEN, { copied: false });
    await stop();
    assert.deepStrictEqual(heard, ['live', 'warn']);
  });

  test('"nothing heard" is still heard', async () => {
    await mutedRecording({ success: true, text: '', processingTime: 5 });
    await stop();
    assert.deepStrictEqual(heard, ['live', 'nothing']);
  });

  test('a failed transcription is still heard', async () => {
    await mutedRecording({ success: false, error: 'boom' });
    await stop();
    assert.deepStrictEqual(heard, ['live', 'warn']);
  });

  test('the countdown warning, which has a popup, is silenced', async (t) => {
    t.mock.timers.enable({ apis: ['setInterval'] });
    const countdowns = [];
    app = await mountCaptureApp({ api: { sendCountdownUpdate: (d) => countdowns.push(d) } });
    globalThis.window.AudioContext = FakeAudioContext;
    let push;
    subscribeSoundSettings({ electronAPI: { onSoundSettings: (fn) => { push = fn; } } });
    app.audio.startRecording = async () => {};
    await app.engineState(CPU);
    for (const [muted, expected] of [[true, []], [false, ['warn']]]) {
      push({ soundVolume: 100, soundMuted: muted });
      await app.toggle();
      heard.length = 0;
      countdowns.length = 0;
      t.mock.timers.tick(540_000);
      assert.ok(countdowns.some((d) => d.active), 'the popup countdown is sent');
      assert.deepStrictEqual(heard, expected, `muted=${muted}`);
      app.audio.stopRecording = async () => new ArrayBuffer(0);
      await app.toggle();
      await settle();
    }
  });

  for (const [what, send] of [
    ['cannot be shown', async () => ({ success: false, error: 'timed out' })],
    ['cannot be asked for', async () => { throw new Error('ipc'); }],
  ]) {
    for (const muted of [true, false]) {
      test(`if the countdown popup ${what}, the warning sounds once (muted=${muted})`, async (t) => {
        t.mock.timers.enable({ apis: ['setInterval'] });
        app = await mountCaptureApp({ api: { sendCountdownUpdate: (d) => (d.active ? send() : Promise.resolve({ success: true })) } });
        globalThis.window.AudioContext = FakeAudioContext;
        let push;
        subscribeSoundSettings({ electronAPI: { onSoundSettings: (fn) => { push = fn; } } });
        push({ soundVolume: 100, soundMuted: muted });
        app.audio.startRecording = async () => {};
        await app.engineState(CPU);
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
  }

  test('a late "no popup" answer never sounds into the next recording', async (t) => {
    t.mock.timers.enable({ apis: ['setInterval'] });
    let answer;
    app = await mountCaptureApp({
      api: { sendCountdownUpdate: (d) => (d.active ? new Promise((r) => { answer ??= r; }) : Promise.resolve({ success: true })) },
    });
    globalThis.window.AudioContext = FakeAudioContext;
    let push;
    subscribeSoundSettings({ electronAPI: { onSoundSettings: (fn) => { push = fn; } } });
    push({ soundVolume: 100, soundMuted: true });
    app.audio.startRecording = async () => {};
    app.audio.stopRecording = async () => new ArrayBuffer(0);
    await app.engineState(CPU);
    await app.toggle();
    t.mock.timers.tick(540_000);
    await app.toggle();
    await settle();
    await app.toggle();
    heard.length = 0;
    answer({ success: false });
    await settle();
    assert.deepStrictEqual(heard, []);
    await app.toggle();
    await settle();
  });
});
