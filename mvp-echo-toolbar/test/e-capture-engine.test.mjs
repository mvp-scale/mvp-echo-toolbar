/**
 * CW-03 / CW-12 / CW-09 and release gaps: the capture engine notices it is dead,
 * rebuilds itself within a bound, and releases what it holds.
 *
 * Fake AudioContext / worklet / mic; mock timers and clock.
 */
import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert';

const contexts = [];
/** What the fake analyser reads (CPU / server dictation). */
let micLevel = 0;
class FakeContext {
  constructor() {
    this.state = 'running';
    this.sampleRate = 16000;
    this.destination = {};
    this.resumed = 0;
    this.audioWorklet = { addModule: async () => {} };
    contexts.push(this);
  }
  async resume() { this.resumed++; this.state = 'running'; }
  async suspend() { this.state = 'suspended'; }
  async close() { this.state = 'closed'; this.onstatechange?.(); }
  createConstantSource() { return { connect: (n) => n, start() {}, stop() {}, disconnect() {} }; }
  createGain() { return { gain: { value: 1 }, connect() {}, disconnect() {} }; }
  createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
  createAnalyser() {
    return { frequencyBinCount: 4, fftSize: 2048, getByteFrequencyData() {}, getFloatTimeDomainData: (b) => b.fill(micLevel) };
  }
}
const worklets = [];
class FakeWorkletNode {
  constructor() { this.port = { onmessage: null }; worklets.push(this); }
  connect() {}
  disconnect() {}
}
function fakeStream({ muted = false } = {}) {
  const track = {
    readyState: 'live', muted, enabled: true, label: 'fake mic',
    stop() { this.readyState = 'ended'; },
    getSettings: () => ({}),
  };
  return { track, getTracks: () => [track], getAudioTracks: () => [track] };
}
class FakeRecorder {
  constructor() { this.state = 'inactive'; this.mimeType = 'audio/webm'; this.stops = 0; }
  start() { this.state = 'recording'; this.onstart?.(); }
  stop() {
    if (this.state === 'inactive') return; // per spec: no event
    this.state = 'inactive';
    this.stops++;
    queueMicrotask(() => this.onstop?.());
  }
}

const deviceListeners = new Set();
let nextStream = () => fakeStream();
globalThis.window = { AudioContext: FakeContext };
globalThis.AudioContext = FakeContext;
globalThis.AudioWorkletNode = FakeWorkletNode;
globalThis.MediaRecorder = FakeRecorder;
globalThis.requestAnimationFrame = () => 1;
globalThis.cancelAnimationFrame = () => {};
Object.defineProperty(globalThis.navigator, 'mediaDevices', {
  configurable: true,
  value: {
    getUserMedia: async () => nextStream(),
    addEventListener: (_n, fn) => deviceListeners.add(fn),
    removeEventListener: (_n, fn) => deviceListeners.delete(fn),
  },
});

const { AudioCapture } = await import('../app/renderer/app/audio/AudioCapture.ts');

const frame = (level = 0.0001, n = 128) => ({ data: new Float32Array(n).fill(level) });
const push = (level, n) => worklets.at(-1).port.onmessage?.(frame(level, n));

function rig() {
  const cap = new AudioCapture();
  cap.recoveryEnabled = true; // opt-in; the default is covered on its own below
  const seen = { cue: 0, stalled: 0, lost: [] };
  cap.onCaptureReady = () => { seen.cue++; };
  cap.onCaptureStalled = () => { seen.stalled++; cap.abortRawRecording?.(); };
  cap.onCaptureLost = (r) => seen.lost.push(r);
  return { cap, seen };
}

beforeEach(() => {
  contexts.length = 0;
  worklets.length = 0;
  deviceListeners.clear();
  nextStream = () => fakeStream();
  micLevel = 0;
});

const clock = (t) => t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });

describe('CW-03 — a start with ZERO worklet frames is a stall, not "talk now"', () => {
  test('cold: no cue, one stall at the 2s deadline', async (t) => {
    clock(t);
    const { cap, seen } = rig();
    await cap.startRawRecording();
    t.mock.timers.tick(1999);
    assert.deepStrictEqual([seen.cue, seen.stalled], [0, 0]);
    t.mock.timers.tick(1);
    assert.deepStrictEqual([seen.cue, seen.stalled], [0, 1]);
    cap.cleanup();
  });

  test('warm: nothing at 150ms, stall only once the full 2s has passed', async (t) => {
    clock(t);
    const { cap, seen } = rig();
    await cap.startRawRecording();
    push(0.05, 16000);
    await cap.stopRawRecording();
    seen.cue = 0;

    await cap.startRawRecording(); // warm
    t.mock.timers.tick(150);
    assert.deepStrictEqual([seen.cue, seen.stalled], [0, 0]);
    t.mock.timers.tick(1849);
    assert.strictEqual(seen.stalled, 0);
    t.mock.timers.tick(1);
    assert.deepStrictEqual([seen.cue, seen.stalled], [0, 1]);
    cap.cleanup();
  });

  test('unchanged: warm with quiet frames flowing still cues at 150ms', async (t) => {
    clock(t);
    const { cap, seen } = rig();
    await cap.startRawRecording();
    push(0.05, 16000);
    await cap.stopRawRecording();
    seen.cue = 0;
    await cap.startRawRecording();
    push(0.0001);
    t.mock.timers.tick(149);
    assert.strictEqual(seen.cue, 0);
    t.mock.timers.tick(1);
    assert.deepStrictEqual([seen.cue, seen.stalled], [1, 0]);
    cap.cleanup();
  });

  test('unchanged: cold with quiet frames flowing cues at 2s, never stalls', async (t) => {
    clock(t);
    const { cap, seen } = rig();
    await cap.startRawRecording();
    push(0.0001);
    t.mock.timers.tick(2000);
    assert.deepStrictEqual([seen.cue, seen.stalled], [1, 0]);
    cap.cleanup();
  });

  test('warm: a first frame arriving after 150ms cues at once', async (t) => {
    clock(t);
    const { cap, seen } = rig();
    await cap.startRawRecording();
    push(0.05, 16000);
    await cap.stopRawRecording();
    seen.cue = 0;
    await cap.startRawRecording();
    t.mock.timers.tick(400);
    assert.strictEqual(seen.cue, 0);
    push(0.0001);
    assert.strictEqual(seen.cue, 1);
    t.mock.timers.tick(5000);
    assert.deepStrictEqual([seen.cue, seen.stalled], [1, 0]);
    cap.cleanup();
  });

  test('the press after a stall gets a rebuilt engine; no same-press retry', async (t) => {
    clock(t);
    const { cap } = rig();
    await cap.startRawRecording();
    t.mock.timers.tick(2000);
    assert.strictEqual(contexts.length, 1, 'nothing is rebuilt inside the stalled press');
    await cap.startRawRecording();
    assert.strictEqual(contexts.length, 2);
    assert.strictEqual(contexts[0].state, 'closed');
    cap.cleanup();
  });

  test('rebuilds are bounded: 3 per 10 minutes, then the window refills', async (t) => {
    clock(t);
    const { cap } = rig();
    const cycle = async () => {
      await cap.startRawRecording();
      await cap.stopRawRecording();
      cap.markEngineStale('test');
    };
    for (let i = 0; i < 6; i++) await cycle();
    assert.strictEqual(contexts.length, 4, 'first engine + 3 rebuilds');
    t.mock.timers.tick(10 * 60 * 1000 + 1);
    await cap.startRawRecording();
    assert.strictEqual(contexts.length, 5);
    cap.cleanup();
  });

  test('off switch restores the old behaviour: cue on timeout, no rebuild', async (t) => {
    clock(t);
    const { cap, seen } = rig();
    cap.recoveryEnabled = false;
    await cap.startRawRecording();
    push(0.0001);
    t.mock.timers.tick(2000);
    assert.deepStrictEqual([seen.cue, seen.stalled], [1, 0]);
    await cap.stopRawRecording();
    cap.markEngineStale('test');
    await cap.startRawRecording();
    assert.strictEqual(contexts.length, 1);
    cap.cleanup();
  });

  test('marking stale during a live recording never tears it down', async (t) => {
    clock(t);
    const { cap } = rig();
    await cap.startRawRecording();
    push(0.05, 400);
    cap.markEngineStale('system resume');
    assert.strictEqual(contexts[0].state, 'running');
    push(0.05, 400);
    const { pcm } = await cap.stopRawRecording();
    assert.strictEqual(pcm.length, 800);
    await cap.startRawRecording();
    assert.strictEqual(contexts.length, 2, 'rebuilt at the next start');
    cap.cleanup();
  });

  test('a wedged context whose close() never settles does not hold up the rebuild', async (t) => {
    clock(t);
    const { cap } = rig();
    await cap.startRawRecording();
    await cap.stopRawRecording();
    contexts[0].close = () => new Promise(() => {});
    cap.markEngineStale('test');
    const start = cap.startRawRecording();
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
    t.mock.timers.tick(1000);
    await start;
    assert.strictEqual(contexts.length, 2);
    cap.cleanup();
  });

  test('an "interrupted" statechange rebuilds at the next start', async (t) => {
    clock(t);
    const { cap } = rig();
    await cap.startRawRecording();
    await cap.stopRawRecording();
    contexts[0].state = 'interrupted';
    contexts[0].onstatechange?.();
    await cap.startRawRecording();
    assert.strictEqual(contexts.length, 2);
    cap.cleanup();
  });
});

describe('by default (recovery not opted into) cold start and cue are as before', () => {
  test('zero frames: cue at 2s cold, no stall; with frames, warm cues at 150ms and nothing is rebuilt', async (t) => {
    clock(t);
    const { cap, seen } = rig();
    cap.recoveryEnabled = new AudioCapture().recoveryEnabled;
    await cap.startRawRecording();
    t.mock.timers.tick(2000);
    assert.deepStrictEqual([seen.cue, seen.stalled], [1, 0]);
    await cap.stopRawRecording(); // no frames: this engine is dropped
    await cap.startRawRecording();
    push(0.0001);
    await cap.stopRawRecording();
    await cap.startRawRecording(); // warm, no frames yet
    t.mock.timers.tick(150);
    assert.deepStrictEqual([seen.cue, seen.stalled], [2, 0]);
    push(0.0001);
    await cap.stopRawRecording();
    cap.markEngineStale('system resume');
    await cap.startRawRecording();
    assert.strictEqual(contexts.length, 2);
    cap.cleanup();
  });
});

describe('CW-12 — any non-running context is resumed, not only "suspended"', () => {
  test('resumes an interrupted context at start', async (t) => {
    clock(t);
    const { cap } = rig();
    cap.recoveryEnabled = false; // resume must not depend on the rebuild
    await cap.startRawRecording();
    await cap.stopRawRecording();
    contexts[0].state = 'interrupted';
    await cap.startRawRecording();
    assert.strictEqual(contexts[0].state, 'running');
    cap.cleanup();
  });
});

describe('CW-09 — mute time and mic loss are observable', () => {
  test('muted time is accumulated over the recording', async (t) => {
    clock(t);
    const stream = fakeStream();
    nextStream = () => stream;
    const { cap } = rig();
    await cap.startRawRecording();
    push(0.0001); // the graph is alive; only the mic is muted
    t.mock.timers.tick(1000);
    stream.track.muted = true; stream.track.onmute();
    t.mock.timers.tick(3000);
    stream.track.muted = false; stream.track.onunmute();
    t.mock.timers.tick(500);
    stream.track.muted = true; stream.track.onmute();
    t.mock.timers.tick(500); // still muted at stop
    const { diag } = await cap.stopRawRecording();
    assert.strictEqual(diag.mutedMs, 3500);
    cap.cleanup();
  });

  test('capturedSeconds reports how much PCM would be lost', async (t) => {
    clock(t);
    const { cap } = rig();
    await cap.startRawRecording();
    push(0.05, 16000);
    push(0.05, 24000);
    assert.strictEqual(cap.capturedSeconds(), 2.5);
    cap.cleanup();
  });

  test('webm path: a mic that ends mid-recording is reported', async (t) => {
    clock(t);
    const stream = fakeStream();
    nextStream = () => stream;
    const { cap, seen } = rig();
    await cap.startRecording();
    stream.track.onended?.();
    assert.deepStrictEqual(seen.lost, ['mic-disconnected']);
    cap.cleanup();
  });

  test('webm path: stopping a recorder that already stopped itself still yields the audio', async () => {
    const { cap } = rig();
    await cap.startRecording();
    const recorder = cap.mediaRecorder;
    recorder.ondataavailable({ data: new Blob(['abcd']) });
    recorder.stop(); // what the browser does when the track ends
    await new Promise((r) => setImmediate(r));
    const result = await Promise.race([
      cap.stopRecording(),
      new Promise((r) => setTimeout(() => r('hung'), 1500)),
    ]);
    assert.notStrictEqual(result, 'hung');
    assert.strictEqual(result.byteLength, 4);
  });
});

describe('INV table 5 — release gaps', () => {
  test('cleanup() stops a MediaRecorder that is still recording', async () => {
    const { cap } = rig();
    await cap.startRecording();
    const recorder = cap.mediaRecorder;
    cap.cleanup();
    assert.strictEqual(recorder.state, 'inactive');
  });

  test('dispose() removes the devicechange listener', async (t) => {
    clock(t);
    const { cap } = rig();
    await cap.startRawRecording();
    assert.strictEqual(deviceListeners.size, 1);
    cap.dispose();
    assert.strictEqual(deviceListeners.size, 0);
  });
});

describe('P1 — no capture await pends forever, and a timeout loses no audio', () => {
  const never = () => new Promise(() => {});
  const flush = async () => { for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r)); };
  /** 'pending' while unsettled; then the value, or the rejection. */
  const watch = (promise) => {
    const w = { status: 'pending' };
    promise.then((value) => { w.status = 'resolved'; w.value = value; }, (error) => { w.status = 'rejected'; w.error = error; });
    return w;
  };
  const after = async (t, ms) => { await flush(); t.mock.timers.tick(ms); await flush(); };
  const withGetUserMedia = async (impl, run) => {
    const original = navigator.mediaDevices.getUserMedia;
    navigator.mediaDevices.getUserMedia = impl;
    try { await run(); } finally { navigator.mediaDevices.getUserMedia = original; }
  };

  for (const method of ['startRawRecording', 'startRecording']) {
    test(`${method}: a mic that never opens gives up, and a late stream is closed`, async (t) => {
      clock(t);
      let arrive;
      await withGetUserMedia(() => new Promise((r) => { arrive = r; }), async () => {
        const { cap } = rig();
        const start = watch(cap[method]());
        await after(t, 30_000);
        assert.strictEqual(start.status, 'rejected');
        assert.strictEqual(start.error.name, 'DeadlineError');
        const late = fakeStream();
        arrive(late);
        await flush();
        assert.strictEqual(late.track.readyState, 'ended', 'nothing is left listening');
        cap.cleanup();
      });
    });
  }

  test('a worklet module that never loads gives up, and the next start builds a fresh engine', async (t) => {
    clock(t);
    const { cap } = rig();
    const original = FakeContext.prototype.createAnalyser;
    let hang = true;
    const Hanging = class extends FakeContext {
      constructor() { super(); if (hang) this.audioWorklet = { addModule: never }; }
    };
    globalThis.AudioContext = Hanging;
    try {
      const start = watch(cap.startRawRecording());
      await after(t, 15_000);
      assert.strictEqual(start.status, 'rejected');
      assert.strictEqual(start.error.name, 'DeadlineError');
      assert.strictEqual(contexts[0].state, 'closed', 'the half-built context is not reused');
      hang = false;
      await cap.startRawRecording();
      assert.strictEqual(contexts.length, 2);
      cap.cleanup();
    } finally {
      globalThis.AudioContext = FakeContext;
      FakeContext.prototype.createAnalyser = original;
    }
  });

  for (const method of ['startRawRecording', 'startRecording']) {
    test(`${method}: an audio context that never resumes gives up`, async (t) => {
      clock(t);
      const Stuck = class extends FakeContext {
        constructor() { super(); this.state = 'suspended'; }
        resume() { return never(); }
      };
      globalThis.AudioContext = window.AudioContext = Stuck;
      try {
        const { cap } = rig();
        const start = watch(cap[method]());
        await after(t, 15_000);
        assert.strictEqual(start.status, 'rejected');
        assert.strictEqual(start.error.name, 'DeadlineError');
        cap.cleanup();
      } finally {
        globalThis.AudioContext = window.AudioContext = FakeContext;
      }
    });
  }

  test('an abandoned start that finishes late does not touch the recording that replaced it', async (t) => {
    clock(t);
    let arrive;
    const { cap } = rig();
    await withGetUserMedia(() => new Promise((r) => { arrive = r; }), async () => {
      const old = watch(cap.startRawRecording());
      await flush();
      cap.cleanup(); // the start watchdog's reset
      navigator.mediaDevices.getUserMedia = async () => fakeStream();
      await cap.startRawRecording();
      push(0.05, 16000);
      const late = fakeStream();
      arrive(late);
      await flush();
      assert.strictEqual(old.status, 'rejected');
      assert.strictEqual(late.track.readyState, 'ended');
      assert.strictEqual(cap.capturedSeconds(), 1, 'the new recording keeps its audio');
      cap.cleanup();
    });
  });

  test('webm: a recorder that delivers its data but never reports stopped still yields the audio', async (t) => {
    clock(t);
    const { cap } = rig();
    await cap.startRecording();
    const recorder = cap.mediaRecorder;
    recorder.stop = () => {
      recorder.state = 'inactive';
      recorder.ondataavailable({ data: new Blob(['abcd']) });
    };
    const stop = watch(cap.stopRecording());
    await after(t, 20_000);
    await flush();
    assert.strictEqual(stop.status, 'resolved');
    assert.strictEqual(stop.value.byteLength, 4);
  });

  test('webm: a stop that finishes after a reset returns its own audio and leaves the new recording alone', async (t) => {
    clock(t);
    const { cap } = rig();
    await cap.startRecording();
    const recorder = cap.mediaRecorder;
    recorder.stop = () => { recorder.state = 'inactive'; };
    const stop = watch(cap.stopRecording());
    await after(t, 60_000);
    assert.strictEqual(stop.status, 'pending', 'with no data yet there is nothing to hand over');
    cap.cleanup(); // the 60s stop valve
    await cap.startRecording();
    const next = cap.mediaRecorder;
    next.ondataavailable({ data: new Blob(['new']) });
    recorder.ondataavailable({ data: new Blob(['abcd']) });
    recorder.onstop();
    await flush();
    assert.strictEqual(stop.status, 'resolved');
    assert.strictEqual(stop.value.byteLength, 4);
    assert.strictEqual(next.state, 'recording');
    assert.strictEqual((await cap.stopRecording()).byteLength, 3);
  });

  for (const [name, render] of [['never finishes', never], ['fails', async () => { throw new Error('render failed'); }]]) {
    test(`raw: a resample that ${name} still yields the audio at 16kHz`, async (t) => {
      clock(t);
      globalThis.AudioBuffer = class { constructor(o) { this.data = new Float32Array(o.length); } getChannelData() { return this.data; } };
      globalThis.OfflineAudioContext = class {
        createBufferSource() { return { connect() {}, start() {} }; }
        startRendering() { return render(); }
      };
      const At48k = class extends FakeContext { constructor() { super(); this.sampleRate = 48000; } };
      globalThis.AudioContext = At48k;
      try {
        const { cap } = rig();
        await cap.startRawRecording();
        push(0.25, 48000);
        const stop = watch(cap.stopRawRecording());
        await flush();
        assert.strictEqual(contexts[0].state, 'suspended', 'engine work does not wait for the resample');
        await after(t, 30_000);
        assert.strictEqual(stop.status, 'resolved');
        assert.strictEqual(stop.value.sampleRate, 16000);
        assert.strictEqual(stop.value.pcm.length, 16000);
        assert.ok(Math.abs(stop.value.pcm[8000] - 0.25) < 1e-6);
        cap.cleanup();
      } finally {
        globalThis.AudioContext = FakeContext;
        delete globalThis.AudioBuffer;
        delete globalThis.OfflineAudioContext;
      }
    });
  }
});

describe('the linear resample fallback covers the whole resample', () => {
  for (const broken of ['AudioBuffer', 'OfflineAudioContext']) {
    test(`audio survives when ${broken} cannot be built`, async (t) => {
      clock(t);
      const real = { AudioContext: globalThis.AudioContext, AudioBuffer: globalThis.AudioBuffer, OfflineAudioContext: globalThis.OfflineAudioContext };
      t.after(() => Object.assign(globalThis, real));
      globalThis.AudioContext = class extends FakeContext { constructor() { super(); this.sampleRate = 48000; } };
      globalThis.AudioBuffer = class { getChannelData() { return { set() {} }; } };
      globalThis.OfflineAudioContext = class {
        createBufferSource() { return { connect() {}, start() {} }; }
        async startRendering() { return { getChannelData: () => new Float32Array(1) }; }
      };
      globalThis[broken] = class { constructor() { throw new Error('allocation failed'); } };
      const { cap } = rig();
      await cap.startRawRecording();
      push(0.5, 4800);
      const { pcm, sampleRate } = await cap.stopRawRecording();
      assert.strictEqual(sampleRate, 16000);
      assert.strictEqual(pcm.length, 1600);
      assert.strictEqual(pcm[800], 0.5);
      cap.cleanup();
    });
  }
});

describe('an interrupted audio context fails a start quickly, and says why', () => {
  const flush = async () => { for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r)); };

  /** A warm engine whose context will not resume. */
  async function stuck(t, { atStart, resume }) {
    clock(t);
    const { cap } = rig();
    cap.recoveryEnabled = false; // the default
    await cap.startRawRecording();
    await cap.stopRawRecording();
    const ctx = contexts[0];
    const listeners = new Set();
    ctx.addEventListener = (_n, fn) => listeners.add(fn);
    ctx.removeEventListener = (_n, fn) => listeners.delete(fn);
    ctx.state = atStart;
    ctx.resume = resume ?? (() => new Promise(() => {}));
    const outcome = {};
    cap.startRawRecording().then(() => { outcome.ok = true; }, (e) => { outcome.error = e; });
    await flush();
    const turn = async (state) => { ctx.state = state; for (const fn of listeners) fn(); await flush(); };
    const tick = async (ms) => { t.mock.timers.tick(ms); await flush(); };
    return { cap, ctx, listeners, outcome, turn, tick };
  }

  test('interrupted at the press: 3s, not 15s', async (t) => {
    const s = await stuck(t, { atStart: 'interrupted' });
    await s.tick(2999);
    assert.deepStrictEqual(s.outcome, {});
    await s.tick(1);
    assert.strictEqual(s.outcome.error?.name, 'AudioInterruptedError');
    assert.strictEqual(s.listeners.size, 0);
    s.cap.cleanup();
  });

  test('turning interrupted while resuming: 3s from that moment', async (t) => {
    const s = await stuck(t, { atStart: 'suspended' });
    await s.tick(1000);
    await s.turn('interrupted');
    await s.tick(3000);
    assert.strictEqual(s.outcome.error?.name, 'AudioInterruptedError');
    s.cap.cleanup();
  });

  test('a resume refused while interrupted is explained too', async (t) => {
    const s = await stuck(t, { atStart: 'interrupted', resume: async () => { throw new Error('InvalidStateError'); } });
    assert.strictEqual(s.outcome.error?.name, 'AudioInterruptedError');
    s.cap.cleanup();
  });

  test('a slow resume that was never interrupted is waited for as before', async (t) => {
    let done;
    const s = await stuck(t, { atStart: 'suspended', resume: () => new Promise((r) => { done = r; }) });
    await s.tick(14000);
    assert.deepStrictEqual(s.outcome, {});
    s.ctx.state = 'running';
    done();
    await flush();
    assert.deepStrictEqual(s.outcome, { ok: true });
    s.cap.cleanup();
  });

  test('a resume that hangs without an interruption is still a plain deadline', async (t) => {
    const s = await stuck(t, { atStart: 'suspended' });
    await s.tick(15000);
    assert.strictEqual(s.outcome.error?.name, 'DeadlineError');
    s.cap.cleanup();
  });
});

describe('cleanup() abandons a start that is still opening the mic', () => {
  test('the late stream is closed and the start does not carry on', async (t) => {
    clock(t);
    const stream = fakeStream();
    let grant;
    nextStream = () => new Promise((r) => { grant = r; });
    const { cap } = rig();
    const start = cap.startRawRecording();
    for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
    cap.cleanup();
    grant(stream);
    await assert.rejects(start, /capture start superseded/);
    assert.strictEqual(stream.track.readyState, 'ended', 'no live mic left behind');
    assert.strictEqual(worklets.length, 0);
  });
});

/** Steps the clock so chained timers run at their own times. */
const run = (t, ms) => { for (let i = 0; i < ms; i += 50) t.mock.timers.tick(Math.min(50, ms - i)); };
function plain() {
  const r = rig();
  r.cap.recoveryEnabled = false; // the default
  r.seen.muted = 0;
  r.cap.onCaptureMuted = () => { r.seen.muted++; };
  return r;
}

describe('a "running" context that delivers no frames is dropped (recovery off)', () => {
  for (const end of ['stopRawRecording', 'abortRawRecording']) {
    test(`${end}: no frames after 2s tears down; the next start makes a new context`, async (t) => {
      clock(t);
      const stream = fakeStream();
      nextStream = () => stream;
      const { cap } = plain();
      await cap.startRawRecording();
      t.mock.timers.tick(2000);
      await cap[end]();
      assert.strictEqual(contexts[0].state, 'closed');
      assert.strictEqual(stream.track.readyState, 'ended');
      nextStream = () => fakeStream();
      await cap.startRawRecording();
      assert.strictEqual(contexts.length, 2);
      cap.cleanup();
    });
  }

  test('kept: a press shorter than 2s, or one with any frame at all', async (t) => {
    clock(t);
    const { cap } = plain();
    await cap.startRawRecording();
    t.mock.timers.tick(1999);
    await cap.stopRawRecording();
    await cap.startRawRecording();
    push(0);
    t.mock.timers.tick(5000);
    await cap.stopRawRecording();
    await cap.startRawRecording();
    assert.strictEqual(contexts.length, 1);
    cap.cleanup();
  });
});

describe('an interrupted context mid-recording is a lost capture', () => {
  test('salvage is asked for while recording, and never when idle', async (t) => {
    clock(t);
    const { cap, seen } = plain();
    const interrupt = () => { contexts[0].state = 'interrupted'; contexts[0].onstatechange(); };
    await cap.startRawRecording();
    push(0.05);
    interrupt();
    assert.deepStrictEqual(seen.lost, ['audio-interrupted']);
    await cap.stopRawRecording();
    interrupt();
    assert.strictEqual(seen.lost.length, 1);
    cap.cleanup();
  });
});

describe('no "talk now" on a muted mic (raw PCM)', () => {
  async function muted(t) {
    clock(t);
    const stream = fakeStream({ muted: true });
    nextStream = () => stream;
    const r = plain();
    await r.cap.startRawRecording();
    const unmute = () => { stream.track.muted = false; stream.track.onunmute(); };
    return { ...r, stream, unmute };
  }

  test('the fallback says muted once, then cues once when unmuted audio flows', async (t) => {
    const { cap, seen, unmute } = await muted(t);
    push(0);
    run(t, 6000);
    assert.deepStrictEqual([seen.cue, seen.muted], [0, 1]);
    unmute();
    assert.strictEqual(seen.cue, 0, 'not on the unmute event itself');
    push(0.05, 16000);
    assert.strictEqual(seen.cue, 1);
    run(t, 6000);
    assert.deepStrictEqual([seen.cue, seen.muted], [1, 1]);
    cap.cleanup();
  });

  test('quiet after unmute: cues a full 2s later, not at the old deadline', async (t) => {
    const { cap, seen, unmute } = await muted(t);
    run(t, 3900);
    push(0);
    unmute();
    run(t, 1950);
    assert.strictEqual(seen.cue, 0);
    run(t, 50);
    assert.strictEqual(seen.cue, 1);
    cap.cleanup();
  });

  test('stopped while muted: a later unmute cues nothing', async (t) => {
    const { cap, seen, unmute } = await muted(t);
    push(0);
    run(t, 2000);
    await cap.stopRawRecording();
    unmute();
    run(t, 6000);
    assert.strictEqual(seen.cue, 0);
    cap.cleanup();
  });
});

describe('server dictation keeps the mic warm between recordings, like the models on this PC', () => {
  const twice = async (t, between = () => {}) => {
    clock(t);
    const opened = [];
    nextStream = () => { const s = fakeStream(); opened.push(s); return s; };
    const { cap, seen } = rig();
    await cap.startRecording();
    await cap.stopRecording();
    await between(cap, opened);
    seen.cue = 0;
    await cap.startRecording();
    return { cap, seen, opened };
  };

  test('the second recording reuses the open mic and cues at 150 ms in a silent room', async (t) => {
    const { cap, seen, opened } = await twice(t);
    assert.strictEqual(opened.length, 1, 'the mic was opened once');
    t.mock.timers.tick(150);
    assert.strictEqual(seen.cue, 1);
    cap.cleanup();
    assert.strictEqual(opened[0].track.readyState, 'ended');
  });

  test('it lets go after the standby time', async (t) => {
    const { cap, opened } = await twice(t, () => t.mock.timers.tick(30_000));
    assert.strictEqual(opened.length, 2);
    assert.strictEqual(opened[0].track.readyState, 'ended');
    cap.cleanup();
  });

  test('after sleep the warm mic is let go, so the next press proves the mic again', async (t) => {
    const { cap, seen, opened } = await twice(t, (c) => c.onSystemResume('resume'));
    assert.strictEqual(opened.length, 2);
    t.mock.timers.tick(1900);
    assert.strictEqual(seen.cue, 0, 'the full cold gate is back');
    cap.cleanup();
  });

  test('"Release after each use" still lets go at once', async (t) => {
    clock(t);
    const stream = fakeStream();
    nextStream = () => stream;
    const { cap } = rig();
    cap.setMicReleaseMode('release-each');
    await cap.startRecording();
    await cap.stopRecording();
    assert.strictEqual(stream.track.readyState, 'ended');
  });

  test('a device change mid-recording waits for the stop; an idle mic that ends is not a lost recording', async (t) => {
    clock(t);
    const stream = fakeStream();
    nextStream = () => stream;
    const { cap, seen } = rig();
    await cap.startRecording();
    cap.requestMicRelease('devicechange');
    assert.strictEqual(stream.track.readyState, 'live');
    await cap.stopRecording();
    assert.strictEqual(stream.track.readyState, 'ended');
    stream.track.onended?.();
    assert.deepStrictEqual(seen.lost, []);
  });
});

describe('CPU / server dictation gets the "talk now" cue', () => {
  test('once, as soon as the mic carries energy', async (t) => {
    clock(t);
    const { cap, seen } = plain();
    micLevel = 0.05;
    await cap.startRecording();
    assert.strictEqual(seen.cue, 0);
    run(t, 300);
    assert.strictEqual(seen.cue, 1);
    run(t, 6000);
    assert.strictEqual(seen.cue, 1);
    cap.cleanup();
  });

  test('once, at 2s in a silent room', async (t) => {
    clock(t);
    const { cap, seen } = plain();
    cap.recoveryEnabled = true; // the raw-PCM stall rule must not apply here
    await cap.startRecording();
    run(t, 1950);
    assert.strictEqual(seen.cue, 0);
    run(t, 50);
    assert.deepStrictEqual([seen.cue, seen.stalled], [1, 0]);
    cap.cleanup();
  });

  test('muted: says so, and cues only after unmute', async (t) => {
    clock(t);
    const stream = fakeStream({ muted: true });
    nextStream = () => stream;
    const { cap, seen } = plain();
    micLevel = 0.05;
    await cap.startRecording();
    run(t, 6000);
    assert.deepStrictEqual([seen.cue, seen.muted], [0, 1]);
    stream.track.muted = false; stream.track.onunmute();
    run(t, 300);
    assert.strictEqual(seen.cue, 1);
    cap.cleanup();
  });

  test('never after stop', async (t) => {
    clock(t);
    const { cap, seen } = plain();
    await cap.startRecording();
    const stopped = cap.stopRecording();
    micLevel = 0.05;
    run(t, 6000);
    await stopped;
    run(t, 6000);
    assert.strictEqual(seen.cue, 0);
  });
});
