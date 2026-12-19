/**
 * WP8c — live transcribe in the capture window, run through the REAL CaptureApp
 * (same harness as j-capture-app.test.mjs) with a fake microphone, fake IPC and
 * a fake GPU worker. Also: AudioCapture.readRaw / onPcmProgress / resampleTo16k,
 * the live signals, and the popup's live view and banner.
 */
import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert';
import { createRequire } from 'node:module';
import { FakeWorker } from '../testkit/fake-worker.mjs';
import { mountCaptureApp, settle } from '../testkit/capture-app-harness.mjs';

const require = createRequire(import.meta.url);
const { STATES } = require('../app/main/tray-manager');
const { AudioCapture, resampleTo16k } = await import('../app/renderer/app/audio/AudioCapture.ts');
const { LIVE_SIGNALS, liveStoppedSignal, liveRefusedSignal, liveHotkeyBanner } = await import('../app/renderer/app/state-signal.ts');
const { LIVE_MAX_S } = await import('../app/renderer/app/live/live-config.ts');

let app;
afterEach(() => { app?.unmount(); app = undefined; });

const gpu = (over = {}) => ({ rev: 1, engine: 'webgpu', modelId: 'webgpu-fixture', status: 'loading', gpu: 'ok', ...over });
const CPU = { rev: 1, engine: 'local', modelId: 'local-fixture', status: 'unknown', gpu: 'ok' };
const REMOTE = { rev: 1, engine: 'remote', modelId: 'remote-fixture', status: 'unknown', gpu: 'ok' };

/**
 * Mounts CaptureApp with a scripted microphone. `chunks` answers
 * live:transcribe-chunk in order (later calls get empty text); `worker` answers the GPU.
 */
async function mountLive({ chunks = [], support, worker, api = {}, secondsAtStop = 12, mutedMs = 0 } = {}) {
  const seen = { chunkCalls: [], updates: [], copies: [], stored: [], starts: 0, stops: 0, batchStarts: 0, aborts: 0 };
  let toggleCb = null;
  let n = 0;
  app = await mountCaptureApp({
    worker,
    api: {
      onLiveShortcutToggle: (cb) => { toggleCb = cb; return () => {}; },
      liveTranscribeChunk: async (buf, opts) => {
        seen.chunkCalls.push({ bytes: buf.byteLength, opts });
        const reply = chunks[n++] ?? { success: true, text: "" };
        return typeof reply === 'function' ? reply() : reply;
      },
      liveUpdate: async (v) => { seen.updates.push(v); return { success: true }; },
      copyToClipboard: async (t) => { seen.copies.push(t); return { success: true }; },
      webgpuStoreTranscription: async (v) => { seen.stored.push(v); },
      ...(support ? { liveSupport: async () => support } : {}),
      ...api,
    },
  });
  const a = app.audio;
  let captured = 0;
  a.startRawRecording = async () => { seen.starts++; };
  a.stopRawRecording = async () => {
    seen.stops++;
    return { pcm: new Float32Array(Math.round(secondsAtStop * 16000)).fill(0.1), sampleRate: 16000, diag: { mutedMs }, peak: 0.1, rms: 0.1 };
  };
  a.abortRawRecording = () => { seen.aborts++; };
  a.cleanup = () => {};
  a.readRaw = (from, to) => ({ pcm: new Float32Array(Math.max(0, Math.round((to - from) * 16000))).fill(0.1), rate: 16000 });
  a.startRecording = async () => { seen.batchStarts++; };
  a.stopRecording = async () => new ArrayBuffer(8);
  a.capturedSeconds = () => captured;
  return {
    seen,
    press: async () => { toggleCb(7); await settle(); },
    /** The microphone has delivered `s` seconds so far. */
    audioAt: async (s) => { captured = s; a.onPcmProgress?.(s); await settle(); },
    hasLiveHandler: () => typeof toggleCb === 'function',
    tooltip: () => app.tray.map((t) => t.detail).filter(Boolean).at(-1),
    trayStates: () => app.tray.map((t) => t.state),
  };
}

const replying = (replies) => () => {
  const w = new FakeWorker();
  w.onPost = (msg) => { const r = replies(msg); if (r) setImmediate(() => w.emit(r)); };
  return w;
};

/** `n` identical decode replies: four that agree release the words. */
const same = (text, n = 8) => Array.from({ length: n }, () => ({ success: true, text }));
const hear = async (live, ...seconds) => { for (const s of seconds) await live.audioAt(s); };

describe('live toggle', () => {
  test('the live shortcut is bound, and a CPU session starts raw PCM and stops with the released text copied', async () => {
    const live = await mountLive({ chunks: same('first part') });
    assert.ok(live.hasLiveHandler(), 'the capture window listens for the live shortcut');
    await app.engineState(CPU);
    await live.press();
    assert.strictEqual(live.seen.starts, 1, 'raw PCM recording started');
    assert.strictEqual(live.seen.batchStarts, 0, 'no webm recorder');
    assert.deepStrictEqual(live.seen.updates[0], { active: true, committed: '', tentative: '', seq: 0 });

    await hear(live, 0.5, 0.9, 1.3, 1.7);
    assert.strictEqual(live.seen.chunkCalls.length, 4, 'the open buffer is decoded again and again');
    assert.strictEqual(live.seen.chunkCalls[0].opts.model, 'local-fixture');
    const sizes = live.seen.chunkCalls.map((c) => c.bytes);
    assert.deepStrictEqual(sizes, [0.5, 0.9, 1.3, 1.7].map((s) => s * 16000 * 4), 'raw f32 PCM at 16 kHz, growing');
    assert.ok(live.seen.updates.some((u) => u.active && u.committed === 'first part'), 'agreed words reach the popup');

    await live.press(); // stop
    assert.strictEqual(live.seen.stops, 1);
    assert.deepStrictEqual(live.seen.copies, ['first part']);
    assert.strictEqual(live.seen.stored.at(-1).text, 'first part');
    assert.strictEqual(live.seen.stored.at(-1).engine, 'live · local (local-fixture)');
    assert.deepStrictEqual(live.seen.updates.at(-1), { active: false, committed: 'first part', tentative: '', seq: live.seen.updates.at(-1).seq });
    assert.ok(live.trayStates().includes('done'), 'the delivered signal');
  });

  test('a remote model uses the same chunk channel', async () => {
    const live = await mountLive({ chunks: same('from the server'), secondsAtStop: 7 });
    await app.engineState(REMOTE);
    await live.press();
    await live.audioAt(6.5);
    assert.strictEqual(live.seen.chunkCalls[0].opts.model, 'remote-fixture');
    await live.press();
    assert.deepStrictEqual(live.seen.copies, ['from the server']);
  });

  test('a GPU session transcribes in the renderer and never calls the chunk channel', async () => {
    const posted = [];
    const live = await mountLive({
      secondsAtStop: 2,
      worker: replying((msg) => {
        posted.push(msg);
        if (msg.type === 'init') return { type: 'ready' };
        return msg.type === 'transcribe' ? { type: 'transcription-result', text: 'alpha bravo', processingTime: 5 } : null;
      }),
    });
    await app.engineState(gpu());
    await app.engineState(gpu({ rev: 2, status: 'ready' }));
    await live.press();
    await live.audioAt(1);
    await live.press();
    const transcribes = posted.filter((m) => m.type === 'transcribe');
    assert.strictEqual(transcribes.length, 2);
    assert.ok(transcribes.every((m) => m.sampleRate === 16000));
    assert.strictEqual(live.seen.chunkCalls.length, 0, 'WebGPU never goes through main');
    assert.deepStrictEqual(live.seen.copies, ['alpha bravo']);
    assert.strictEqual(live.seen.stored.at(-1).engine, 'live · webgpu (webgpu-fixture)');
  });

  test('a streaming GPU model is fed only new audio', async () => {
    const posted = [];
    const sizes = []; // read before the transfer empties the buffer
    const make = replying((msg) => {
        posted.push(msg);
        if (msg.type === 'init') return { type: 'ready' };
        return msg.type === 'stream' ? { type: 'stream-result', text: 'alpha bravo.' } : null;
      });
    const live = await mountLive({
      secondsAtStop: 2,
      support: { success: true, supported: false, mode: 'text', streaming: true },
      worker: () => {
        const w = make();
        const post = w.postMessage.bind(w);
        w.postMessage = (msg, transfer) => { if (msg.type === 'stream') sizes.push(msg.audio.length); post(msg, transfer); };
        return w;
      },
    });
    await app.engineState(gpu());
    await app.engineState(gpu({ rev: 2, status: 'ready' }));
    await live.press();
    await hear(live, 1, 1.6);
    await live.press();
    const fed = posted.filter((m) => m.type === 'stream');
    assert.deepStrictEqual(fed.map((m) => [m.start, m.end]), [[true, false], [false, false], [false, true]]);
    assert.strictEqual(sizes.reduce((n, x) => n + x, 0), 2 * 16000, 'every sample once');
    assert.strictEqual(posted.filter((m) => m.type === 'transcribe').length, 0);
    assert.deepStrictEqual(live.seen.copies, ['alpha bravo.']);
  });

  test('a model that cannot do live is refused with its own reason, and nothing records', async () => {
    const live = await mountLive({ support: { success: true, supported: false, mode: 'none', reason: 'This model cannot run live' } });
    await app.engineState(CPU);
    await live.press();
    assert.strictEqual(live.seen.starts, 0);
    assert.deepStrictEqual(live.seen.updates.at(-1), { active: false, committed: '', tentative: '', seq: 0 }, 'a refused start is reported to main');
    assert.strictEqual(live.tooltip(), liveRefusedSignal('This model cannot run live').detail);
    assert.match(live.tooltip(), /Live not available: This model cannot run live/);
    // not locked out: the next press asks again
    await live.press();
    assert.strictEqual(live.seen.starts, 0);
  });

  test('a model with no preview records, says so, and transcribes once at stop', async () => {
    const live = await mountLive({ support: { success: true, supported: true, mode: 'none' }, chunks: [{ success: true, text: 'whole thing' }] });
    await app.engineState(CPU);
    await live.press();
    assert.strictEqual(live.tooltip(), LIVE_SIGNALS.noPreview.detail);
    await live.audioAt(30);
    assert.strictEqual(live.seen.chunkCalls.length, 0, 'nothing while recording');
    await live.press();
    assert.strictEqual(live.seen.chunkCalls.length, 1);
    assert.deepStrictEqual(live.seen.copies, ['whole thing']);
  });

  test('a GPU model that is still loading refuses the press, as a dictation press does', async () => {
    const live = await mountLive();
    await app.engineState(gpu());
    await live.press();
    assert.strictEqual(live.seen.starts, 0);
    assert.deepStrictEqual(live.seen.updates.at(-1), { active: false, committed: '', tentative: '', seq: 0 }, 'a refused start is reported to main');
    assert.match(live.tooltip(), /GPU model is still loading|Loading|loading/);
  });

  test('a start that fails says why and does not lock the shortcut', async () => {
    const live = await mountLive({ chunks: [{ success: true, text: 'later' }] });
    await app.engineState(CPU);
    let fail = true;
    app.audio.startRawRecording = async () => { if (fail) { const e = new Error('x'); e.name = 'NotAllowedError'; throw e; } live.seen.starts++; };
    await live.press();
    assert.strictEqual(live.tooltip(), 'Microphone blocked: check Windows privacy settings');
    assert.strictEqual(live.seen.updates.at(-1).active, false, 'the popup is told live ended');
    fail = false;
    await live.press();
    assert.strictEqual(live.seen.starts, 1, 'the next press starts');
  });

  test('auto-stops at the same limit as dictation', async () => {
    const live = await mountLive({ chunks: [{ success: true, text: 'long' }] });
    await app.engineState(CPU);
    await live.press();
    await live.audioAt(LIVE_MAX_S + 1);
    assert.strictEqual(live.seen.stops, 1);
    assert.ok(live.seen.copies.length === 1);
  });
});

describe('audio a live session could not put into text is held for retry', () => {
  const failing = { success: false, error: 'no answer', code: 'timeout' };

  test('CPU: nothing transcribed at all keeps the recording, as the message says', async () => {
    const live = await mountLive({ chunks: [failing, failing, failing, failing] });
    await app.engineState(CPU);
    await live.press();
    await live.press();
    assert.ok(app.kept.get()?.pcm?.length, 'the audio is held');
    assert.strictEqual(app.kept.isOnlyCopy?.() ?? app.kept.get() !== null, true);
  });

  test('CPU: part of the speech missing keeps the audio as the only copy of that part', async () => {
    const live = await mountLive({ chunks: [{ success: true, text: 'kept words' }, failing] });
    await app.engineState(CPU);
    await live.press();
    await live.audioAt(8.5);
    await live.press();
    assert.ok(app.kept.get(), 'the audio is held');
    assert.strictEqual(app.kept.isOnlyCopy(), true);
  });

  test('a clipboard failure does not replace an earlier recording that is the only copy', async () => {
    const live = await mountLive({ chunks: same('all of it'), api: { copyToClipboard: async () => ({ success: false }) } });
    await app.engineState(CPU);
    const earlier = { plan: { modelId: 'local-fixture' }, language: 'en', durationSec: 5, mutedMs: 0, pcm: new Float32Array(80000) };
    app.kept.keep(earlier);
    await live.press();
    await hear(live, 0.5, 0.9, 1.3, 1.7);
    await live.press();
    assert.strictEqual(app.kept.get(), earlier);
  });
});

describe('failures', () => {
  test('a failed chunk keeps the earlier text, and the signal says part was missed', async () => {
    const live = await mountLive({ chunks: [{ success: true, text: 'kept words' }, { success: false, error: 'no answer', code: 'timeout' }] });
    await app.engineState(CPU);
    await live.press();
    await live.audioAt(8.5);
    await live.press();
    assert.deepStrictEqual(live.seen.copies, ['kept words'], 'the earlier text is still copied');
    assert.strictEqual(live.tooltip(), LIVE_SIGNALS.partlyFailed.detail);
  });

  test('a failed chunk does not end the session: later chunks still run', async () => {
    const live = await mountLive({ chunks: [{ success: false, error: 'x', code: 'timeout' }, { success: true, text: 'recovered' }], secondsAtStop: 18 });
    await app.engineState(CPU);
    await live.press();
    await live.audioAt(8.5);
    await live.audioAt(16.7);
    assert.strictEqual(live.seen.chunkCalls.length, 2);
    assert.strictEqual(live.seen.stops, 0, 'still live');
    await live.press();
    assert.deepStrictEqual(live.seen.copies, ['recovered']);
  });

  test('a terminal error ends the session with its reason', async () => {
    const live = await mountLive({ chunks: [{ success: false, error: 'Parakeet is not available here', code: 'loader-unavailable', terminal: true }] });
    await app.engineState(CPU);
    await live.press();
    await live.audioAt(8.5);
    await settle();
    assert.strictEqual(live.seen.stops, 1, 'the session stopped itself');
    assert.deepStrictEqual(live.seen.copies, [], 'nothing to copy');
    assert.strictEqual(live.tooltip(), liveStoppedSignal('Parakeet is not available here').detail);
    // ...and the shortcut works again
    await live.press();
    assert.strictEqual(live.seen.starts, 2);
  });

  test('copy that cannot be verified is reported, and the text still reaches the popup store', async () => {
    const live = await mountLive({ chunks: [{ success: true, text: 'text' }], api: { copyToClipboard: async () => ({ success: false }) }, secondsAtStop: 9 });
    await app.engineState(CPU);
    await live.press();
    await live.audioAt(8.5);
    await live.press();
    assert.strictEqual(live.seen.stored.at(-1).text, 'text');
    assert.match(live.tooltip(), /Copy failed/);
  });

  test('a silent session says nothing was heard and copies nothing', async () => {
    const live = await mountLive({ chunks: [{ success: true, text: '' }], secondsAtStop: 4 });
    await app.engineState(CPU);
    await live.press();
    await live.press();
    assert.deepStrictEqual(live.seen.copies, []);
    assert.ok(live.trayStates().includes('empty'));
  });

  test('a mic lost after enough audio transcribes what was captured', async () => {
    const live = await mountLive({ chunks: [{ success: true, text: 'salvaged' }], secondsAtStop: 5 });
    await app.engineState(CPU);
    await live.press();
    app.audio.capturedSeconds = () => 5;
    app.audio.onCaptureLost('device removed');
    await settle();
    assert.deepStrictEqual(live.seen.copies, ['salvaged']);
  });

  test('a mic lost too early drops the session and says so', async () => {
    const live = await mountLive();
    await app.engineState(CPU);
    await live.press();
    app.audio.capturedSeconds = () => 1;
    app.audio.onCaptureLost('device removed');
    await settle();
    assert.strictEqual(live.tooltip(), 'Microphone disconnected: recording lost');
    assert.deepStrictEqual(live.seen.copies, []);
    assert.strictEqual(live.seen.updates.at(-1).active, false);
  });
});

describe('live and batch never run together', () => {
  test('batch recording still works, before and after a live session', async () => {
    const copies = [];
    const live = await mountLive({
      chunks: [{ success: true, text: 'live words' }],
      secondsAtStop: 3,
      api: {
        processAudio: async () => ({ success: true, text: 'dictated words', processingTime: 5 }),
        copyToClipboard: async (t) => { copies.push(t); return { success: true }; },
      },
    });
    await app.engineState(REMOTE);
    await app.toggle();
    await app.toggle();
    await settle();
    assert.deepStrictEqual(copies, ['dictated words']);
    assert.strictEqual(live.seen.batchStarts, 1);

    await live.press();
    await live.audioAt(2);
    await live.press();
    assert.strictEqual(live.seen.starts, 1);

    await app.toggle();
    await app.toggle();
    await settle();
    assert.strictEqual(live.seen.batchStarts, 2);
    assert.strictEqual(copies.filter((t) => t === 'dictated words').length, 2);
  });

  test('live is refused while a batch recording is active', async () => {
    const live = await mountLive();
    await app.engineState(REMOTE);
    await app.toggle(); // dictation recording
    assert.strictEqual(live.seen.batchStarts, 1);
    await live.press();
    assert.strictEqual(live.seen.starts, 0, 'live did not open a second capture');
    assert.deepStrictEqual(live.seen.updates.at(-1), { active: false, committed: '', tentative: '', seq: 0 }, 'a refused start is reported to main');
    assert.strictEqual(live.tooltip(), LIVE_SIGNALS.blockedByDictation.detail);
    // the dictation is untouched: its stop still works
    await app.toggle();
    await settle();
    assert.strictEqual(live.seen.starts, 0);
  });

  test('a dictation press while live runs is refused, and live carries on', async () => {
    const live = await mountLive({ chunks: [{ success: true, text: 'still live' }], secondsAtStop: 9 });
    await app.engineState(CPU);
    await live.press();
    await app.toggle();
    assert.strictEqual(live.seen.batchStarts, 0, 'no dictation capture');
    assert.strictEqual(live.tooltip(), LIVE_SIGNALS.busyLive.detail);
    await live.audioAt(8.5);
    await live.press();
    assert.deepStrictEqual(live.seen.copies, ['still live']);
  });

  test('the tray retry is refused while live runs', async () => {
    const live = await mountLive();
    await app.engineState(CPU);
    app.kept.keep({ plan: { modelId: 'local-fixture' }, language: 'en', durationSec: 5, mutedMs: 0, webm: new Uint8Array([1]) });
    await live.press();
    await app.retry();
    assert.ok(app.kept.get(), 'the held audio was not consumed');
  });

  test('a second live press while the first is still starting is ignored', async () => {
    const live = await mountLive();
    await app.engineState(CPU);
    let release;
    app.audio.startRawRecording = () => new Promise((r) => { release = r; live.seen.starts++; });
    await live.press();
    await live.press();
    assert.strictEqual(live.seen.starts, 1);
    release();
    await settle();
  });
});

describe('logs', () => {
  const SPOKEN = 'zebra quartz dictated sentence';
  test('dictated text is not logged: CPU live path', async () => {
    const live = await mountLive({ chunks: [{ success: true, text: SPOKEN }, { success: true, text: SPOKEN }] });
    await app.engineState(CPU);
    await live.press();
    await live.audioAt(8.5);
    await live.press();
    assert.deepStrictEqual(live.seen.copies, [SPOKEN]);
    assert.ok(app.logged.some((l) => l.startsWith('debug:renderer-log')), 'logging was captured');
    assert.deepStrictEqual(app.logged.filter((l) => /zebra|quartz/.test(l)), []);
  });

  test('dictated text is not logged: GPU live path', async () => {
    const live = await mountLive({
      secondsAtStop: 4,
      worker: replying((msg) => msg.type === 'init' ? { type: 'ready' }
        : msg.type === 'transcribe' ? { type: 'transcription-result', text: SPOKEN, processingTime: 5, words: [{ text: 'zebra', start_time: 0.1, end_time: 0.5 }, { text: 'quartz', start_time: 0.6, end_time: 1.0 }] } : null),
    });
    await app.engineState(gpu());
    await app.engineState(gpu({ rev: 2, status: 'ready' }));
    await live.press();
    await live.audioAt(3.2);
    await live.press();
    assert.ok(live.seen.copies.length === 1 && /zebra/.test(live.seen.copies[0]));
    assert.deepStrictEqual(app.logged.filter((l) => /zebra|quartz/.test(l)), []);
  });
});

describe('AudioCapture live tap', () => {
  const capture = () => {
    const a = new AudioCapture();
    a.pcmChunks = [Float32Array.from([0, 1, 2, 3]), Float32Array.from([4, 5, 6, 7]), Float32Array.from([8, 9])];
    a.pcmSamples = 10;
    a.rawContextRate = 10; // 10 samples per second keeps the arithmetic readable
    return a;
  };

  test('readRaw returns a copy of any span, across chunk boundaries', () => {
    const a = capture();
    const { pcm, rate } = a.readRaw(0.3, 0.9);
    assert.deepStrictEqual([...pcm], [3, 4, 5, 6, 7, 8]);
    assert.strictEqual(rate, 10);
    pcm[0] = 99;
    assert.strictEqual(a.pcmChunks[0][3], 3, 'it is a copy');
    assert.strictEqual(a.pcmSamples, 10, 'it consumes nothing');
  });

  test('readRaw clamps to what exists', () => {
    const a = capture();
    assert.deepStrictEqual([...a.readRaw(0.8, 5).pcm], [8, 9]);
    assert.strictEqual(a.readRaw(5, 6).pcm.length, 0);
    assert.deepStrictEqual([...a.readRaw(-1, 0.2).pcm], [0, 1]);
  });

  test('capturedSeconds is unchanged by the running counter', () => {
    const a = capture();
    a.rawWorklet = {};
    assert.strictEqual(a.capturedSeconds(), 1);
  });

  test('onPcmProgress is throttled to 100 ms, and a throwing listener does not break capture', (t) => {
    t.mock.timers.enable({ apis: ['Date'] });
    t.mock.timers.tick(1000); // the mocked clock starts at 0
    const a = capture();
    const seen = [];
    a.onPcmProgress = (s) => { seen.push(s); throw new Error('listener'); };
    a.notePcmProgress();
    a.notePcmProgress();
    assert.deepStrictEqual(seen, [1], 'the second call is inside the window');
    t.mock.timers.tick(120);
    a.notePcmProgress();
    assert.strictEqual(seen.length, 2);
  });

  test('with no listener nothing runs', () => {
    const a = capture();
    assert.doesNotThrow(() => a.notePcmProgress());
  });

  test('resampleTo16k leaves 16 kHz audio exactly as it was', async () => {
    const pcm = Float32Array.from([0.1, -0.2, 0.3]);
    assert.strictEqual(await resampleTo16k(pcm, 16000), pcm);
    assert.strictEqual((await resampleTo16k(new Float32Array(0), 48000)).length, 0);
  });

  test('resampleTo16k falls back to interpolation and gives the right length', async () => {
    const quiet = console.warn;
    console.warn = () => {};
    try {
      const out = await resampleTo16k(new Float32Array(48000).fill(0.25), 48000); // no AudioBuffer in Node
      assert.strictEqual(out.length, 16000);
      assert.ok(Math.abs(out[100] - 0.25) < 1e-6);
    } finally { console.warn = quiet; }
  });
});

describe('live signals and banner', () => {
  test('every live signal is a real tray state with a tooltip that fits and never claims Ready', () => {
    const all = [...Object.values(LIVE_SIGNALS), liveStoppedSignal('x'), liveRefusedSignal('y')];
    for (const s of all) {
      assert.ok(STATES[s.tray], `${s.tray} is a tray state`);
      assert.ok(s.detail && s.detail.length <= 127, s.detail);
      assert.doesNotMatch(s.detail, /\bReady\b/);
    }
  });

  test('refusals are audible', () => {
    assert.strictEqual(LIVE_SIGNALS.busyLive.cue, 'refused');
    assert.strictEqual(LIVE_SIGNALS.blockedByDictation.cue, 'refused');
    assert.strictEqual(liveRefusedSignal('x').cue, 'refused');
  });

  test('a long reason cannot overflow the tooltip', () => {
    assert.ok(liveStoppedSignal('x'.repeat(500)).detail.length <= 127);
  });

  test('the live banner shows only for a key that failed, not for one that is off on purpose', () => {
    assert.strictEqual(liveHotkeyBanner(null), null);
    assert.strictEqual(liveHotkeyBanner({ label: 'Ctrl+Alt+X', registered: true, reason: null }), null);
    assert.strictEqual(liveHotkeyBanner({ label: 'Ctrl+Alt+X', registered: false, reason: 'Off: same as the dictation hotkey' }), null);
    assert.match(liveHotkeyBanner({ label: 'Ctrl+Alt+X', registered: false, reason: null }), /Live hotkey Ctrl\+Alt\+X is not working/);
  });
});
