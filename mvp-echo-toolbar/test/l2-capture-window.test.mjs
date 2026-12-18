/** The capture window's own wiring, run for real: what it says, logs and keeps. */
import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert';
import { FakeWorker } from '../testkit/fake-worker.mjs';
import { mountCaptureApp, settle } from '../testkit/capture-app-harness.mjs';

const { statusLabel } = await import('../app/renderer/app/engine-status-label.ts');
const { micErrorSignal } = await import('../app/renderer/app/state-signal.ts');

let app;
afterEach(() => { app?.unmount(); app = undefined; });

const gpu = (over = {}) => ({ rev: 1, engine: 'webgpu', modelId: 'webgpu-parakeet-0.6b', status: 'loading', gpu: 'ok', ...over });
const failed = (over = {}) => gpu({ rev: 2, status: 'failed', failure: { kind: 'unknown' }, ...over });
const CPU = { rev: 1, engine: 'local', modelId: 'local-fast', status: 'unknown', gpu: 'ok' };
const pcmJob = () => ({ plan: { modelId: 'webgpu-parakeet-0.6b' }, language: 'en', durationSec: 2, mutedMs: 0, pcm: new Float32Array(32000).fill(0.2), sampleRate: 16000 });
const noWorker = () => { throw new Error('no worker'); };
const deferred = () => {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
};

/** A server model: the one path that still records webm. */
const SERVER = { rev: 1, engine: 'remote', modelId: 'server-model', status: 'unknown', gpu: 'ok' };

describe('the off switches the window was given', () => {
  const line = async (api) => {
    app = await mountCaptureApp({ api });
    return app.logged.filter((l) => l.startsWith('debug:renderer-log') && l.includes('switches off'));
  };

  test('are named once in the app log', async () => {
    assert.deepStrictEqual(await line({ switchesOff: ['hotkeyRegrant', 'micSalvage'] }),
      ['debug:renderer-log CaptureApp: switches off in this window: hotkeyRegrant, micSalvage']);
  });

  test('an empty list reads as none', async () => {
    assert.deepStrictEqual(await line({ switchesOff: [] }),
      ['debug:renderer-log CaptureApp: switches off in this window: none']);
  });

  test('no list at all is not reported as none', async () => {
    assert.deepStrictEqual(await line({}),
      ['debug:renderer-log CaptureApp: switches off in this window: unknown (preload sent no list)']);
  });
});

describe('with hotkeyRegrant off, nothing offers a press that does nothing', () => {
  /** Three real failed loads: the timers carry the first two retries. */
  const exhaust = async (t, switchesOff, loads = 3) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
    let spawned = 0;
    app = await mountCaptureApp({ api: { switchesOff }, worker: () => { spawned++; return noWorker(); } });
    await app.engineState(gpu());
    for (const ms of [5_000, 20_000].slice(0, loads - 1)) {
      t.mock.timers.tick(ms);
      await settle();
    }
    assert.strictEqual(spawned, loads);
    await app.engineState(failed());
    return { spawned: () => spawned };
  };
  const last = () => app.tray.at(-1).detail;
  const press = async (t) => {
    t.mock.timers.tick(16_000); // past the 15s gap after a failure
    await app.toggle();
  };

  test('retries used up: the tooltip, the refused press and the retry say what does work', async (t) => {
    const run = await exhaust(t, ['hotkeyRegrant']);
    assert.strictEqual(last(), 'GPU model failed to load: select GPU again in Settings to retry');
    await press(t);
    assert.strictEqual(run.spawned(), 3, 'the press really did nothing');
    assert.strictEqual(last(), 'Not recording: GPU model failed. Select GPU again in Settings to retry, or choose CPU');
    app.kept.keep(pcmJob());
    await app.retry();
    assert.strictEqual(last(), 'GPU model not loaded: select GPU again in Settings, then retry');
    assert.ok(app.kept.get(), 'the audio is still held');
  });

  test('retries left: a press does load, so the tooltip still offers it', async (t) => {
    const run = await exhaust(t, ['hotkeyRegrant'], 1);
    assert.strictEqual(last(), 'GPU model failed to load: press the hotkey to retry');
    await press(t);
    assert.strictEqual(run.spawned(), 2);
  });

  test('switch on: wording unchanged after the retries are used up', async (t) => {
    const run = await exhaust(t, []);
    assert.strictEqual(last(), 'GPU model failed to load: press the hotkey to retry');
    await press(t);
    assert.strictEqual(run.spawned(), 4);
  });

  test('the popup, which cannot count retries, gives the advice that always works', () => {
    const record = failed();
    const popup = (switchesOff) => {
      const before = globalThis.window;
      globalThis.window = { electronAPI: { switchesOff } };
      try {
        return [record, failed({ failure: { kind: 'transport' } })].map((r) => statusLabel(r).label);
      } finally {
        globalThis.window = before;
      }
    };
    assert.deepStrictEqual(popup([]), [
      'GPU model failed to load — press the hotkey to retry',
      'Could not get GPU model — press the hotkey to retry',
    ]);
    assert.deepStrictEqual(popup(['hotkeyRegrant']), [
      'GPU model failed to load — select GPU again in Settings to retry',
      'Could not get GPU model — select GPU again in Settings to retry',
    ]);
  });
});

describe('an interrupted audio context', () => {
  test('is explained in the tray', async () => {
    app = await mountCaptureApp();
    app.audio.startRecording = async () => { throw Object.assign(new Error('x'), { name: 'AudioInterruptedError' }); };
    await app.engineState(SERVER);
    await app.toggle();
    assert.strictEqual(app.tray.at(-1).detail, 'Not recording: the system interrupted audio. Press the hotkey to try again');
    assert.strictEqual(micErrorSignal({ name: 'AudioInterruptedError' }).cue, 'warn');
  });
});

describe('a press ignored while the mic opens', () => {
  test('its warning goes once the mic is open (the webm path has no ready cue to clear it)', async () => {
    const opened = deferred();
    app = await mountCaptureApp();
    app.audio.startRecording = () => opened.promise;
    await app.engineState(SERVER);
    await app.toggle();
    await app.toggle();
    assert.strictEqual(app.tray.at(-1).detail, 'Microphone still starting: press ignored');
    opened.resolve();
    await settle();
    assert.deepStrictEqual(app.tray.at(-1), { state: 'recording', detail: undefined });
  });

  test('a start nobody interrupted paints nothing extra', async () => {
    app = await mountCaptureApp();
    app.audio.startRecording = async () => {};
    await app.engineState(SERVER);
    app.tray.length = 0;
    await app.toggle();
    assert.deepStrictEqual(app.tray, [{ state: 'recording', detail: undefined }]);
  });
});

describe('a stop that outlasts its safety timeout', () => {
  test('the audio that arrives late is kept for retry, not transcribed', async (t) => {
    const stop = deferred();
    let transcribed = 0;
    app = await mountCaptureApp({ api: { processAudio: async () => { transcribed++; return { success: true, text: 'x' }; } } });
    app.audio.startRecording = async () => {};
    app.audio.stopRecording = () => stop.promise;
    await app.engineState(SERVER);
    await app.toggle();
    t.mock.timers.enable({ apis: ['setTimeout'] });
    await app.toggle();
    t.mock.timers.tick(60_000);
    await settle();
    assert.strictEqual(app.kept.get(), null);
    stop.resolve(new ArrayBuffer(8));
    await settle();
    assert.strictEqual(app.kept.get()?.webm.byteLength, 8);
    assert.strictEqual(transcribed, 0);
    assert.strictEqual(app.tray.at(-1).detail, 'Timed out. Recording kept: right-click to retry');
  });
});

describe('retry while a load is under way but not yet in the worker', () => {
  test('says it is loading', async () => {
    const version = deferred();
    app = await mountCaptureApp({ api: { getAppVersion: () => version.promise }, worker: noWorker });
    await app.engineState(gpu());
    assert.strictEqual(app.orchestrator.isLoading(), false);
    app.kept.keep(pcmJob());
    await app.retry();
    assert.strictEqual(app.tray.at(-1).detail, 'Loading the GPU model: retry again shortly');
    version.resolve('0.0.0');
    await settle();
  });
});

describe('--replay', () => {
  const SPOKEN = 'zebra quartz dictated sentence';
  const wav = () => {
    const samples = 8000;
    const v = new DataView(new ArrayBuffer(44 + samples * 2));
    const str = (off, s) => [...s].forEach((c, i) => v.setUint8(off + i, c.charCodeAt(0)));
    str(0, 'RIFF'); str(8, 'WAVE'); str(12, 'fmt ');
    v.setUint32(16, 16, true); v.setUint16(22, 1, true); v.setUint32(24, 16000, true); v.setUint16(34, 16, true);
    str(36, 'data'); v.setUint32(40, samples * 2, true);
    for (let i = 0; i < samples; i++) v.setInt16(44 + i * 2, 8000, true);
    return v.buffer;
  };

  test('never logs the transcript; it goes to the popup, and the log can still compare runs', async () => {
    let replay;
    const stored = [];
    let reply = SPOKEN;
    app = await mountCaptureApp({
      api: {
        onWebgpuInitOrchestrator: () => () => {},
        onReplayAudio: (fn) => { replay = fn; return () => {}; },
        webgpuStoreTranscription: async (r) => { stored.push(r.text); },
      },
      worker: () => {
        const w = new FakeWorker();
        w.onPost = (m) => {
          if (m.type === 'init') setImmediate(() => w.emit({ type: 'ready' }));
          if (m.type === 'transcribe') setImmediate(() => w.emit({ type: 'transcription-result', text: reply, processingTime: 5 }));
        };
        return w;
      },
    });
    await app.engineState(gpu());
    await app.engineState(gpu({ rev: 2, status: 'ready' }));
    for (const text of [SPOKEN, SPOKEN, `${SPOKEN}!`]) {
      reply = text;
      replay(wav());
      await settle();
    }
    assert.deepStrictEqual(stored, [SPOKEN, SPOKEN, `${SPOKEN}!`]);
    assert.deepStrictEqual(app.logged.filter((l) => /zebra|quartz/.test(l)), []);
    const marks = app.logged
      .filter((l) => l.startsWith('diag:record replay'))
      .map((l) => l.match(/result=(\d+ch hash=[0-9a-f]{4})/)?.[1]);
    assert.strictEqual(marks.length, 3, app.logged.join('\n'));
    assert.ok(marks[0] && marks[0] === marks[1] && marks[1] !== marks[2], marks.join(' | '));
  });
});

describe('pressCanRetry', () => {
  test('is false only with the re-grant off, the strikes used up and no cooldown passed', async () => {
    const { createBoundedInit } = await import('../app/renderer/app/init-gate.ts');
    const before = globalThis.window;
    try {
      const outcomes = [];
      for (const switchesOff of [[], ['hotkeyRegrant'], ['hotkeyRegrant', 'strikeReset', 'initRetryTimer']]) {
        globalThis.window = { electronAPI: { switchesOff: [...switchesOff, 'initRetryTimer'] } };
        let now = 0;
        const gate = createBoundedInit({
          attempt: async () => { throw new Error('x'); }, isBusy: () => false, shouldRetry: () => false,
          clock: { now: () => now, setTimeout: () => 0, clearTimeout() {} },
        });
        const seen = [gate.pressCanRetry()];
        for (let i = 0; i < 3; i++) { now += 30_000; await gate.init(); }
        seen.push(gate.pressCanRetry());
        now += 5 * 60_000; // the cooldown that forgives strikes
        seen.push(gate.pressCanRetry());
        outcomes.push(seen);
      }
      assert.deepStrictEqual(outcomes, [[true, true, true], [true, false, true], [true, false, false]]);
    } finally {
      globalThis.window = before;
    }
  });
});
