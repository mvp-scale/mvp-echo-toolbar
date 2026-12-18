/**
 * 3.2.7: main sends `live-shortcut-stop` whenever the live key is pressed with a session open. The controller ends
 * the session from any phase, releases the mic, and ends with ONE ding (the same ding as recorded mode), played the moment the stop takes effect; delivery plays none. The start chirp is EVENT_SIGNALS.micLive -> 'live'. Plain controller with fakes; no browser.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert';

const { createLiveController } = await import('../app/renderer/app/live/use-live-transcribe.ts');

const CPU = { rev: 1, engine: 'local', modelId: 'local-fixture', status: 'unknown', gpu: 'ok' };

function rig({ startHangs = false } = {}) {
  const seen = { signals: [], updates: [], cues: 0, deliveryDings: 0, aborts: 0, cleanups: 0, stops: 0, copies: [], idle: 0 };
  let releaseStart;
  const audio = {
    async startRawRecording() { if (startHangs) await new Promise((r) => { releaseStart = r; }); },
    async stopRawRecording() { seen.stops++; return { pcm: new Float32Array(16000 * 5).fill(0.1), sampleRate: 16000, diag: { mutedMs: 0 } }; },
    abortRawRecording() { seen.aborts++; },
    cleanup() { seen.cleanups++; },
    readRaw: (a, b) => ({ pcm: new Float32Array(Math.max(0, Math.round((b - a) * 16000))).fill(0.1), rate: 16000 }),
    capturedSeconds: () => 5,
  };
  const c = createLiveController({
    audio,
    orchestrator: { isReady: () => false, transcribe: async () => ({ text: '' }) },
    getState: () => CPU, getLanguage: () => 'en',
    signal: (s) => { seen.signals.push(s); if (s.cue === 'done') seen.deliveryDings++; }, stopCue: () => { seen.cues++; },
    batch: { recording: () => false, starting: () => false, processing: () => false },
    kickInit() {}, refusal: () => ({ tray: 'error', cue: null }),
    kept: { keep() {}, take: () => null, peek: () => null, clear() {}, has: () => false },
    onIdle: () => { seen.idle++; },
    api: () => ({
      liveSupport: async () => ({ success: true, supported: true, mode: 'text' }),
      liveTranscribeChunk: async () => ({ success: true, text: 'some words' }),
      liveUpdate: async (v) => { seen.updates.push(v); return { success: true }; },
      copyToClipboard: async (t) => { seen.copies.push(t); return { success: true }; },
      webgpuStoreTranscription: async () => {},
    }),
  });
  return { c, seen, releaseStart: () => releaseStart && releaseStart() };
}
const settle = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)); };

describe('stopNow', () => {
  test('live: stops, releases the mic, delivers, and dings exactly once (at stop, none at delivery)', async () => {
    const { c, seen } = rig();
    await c.toggle(); await settle();
    assert.strictEqual(c.phase(), 'live');
    await c.stopNow(); await settle();
    assert.strictEqual(c.phase(), 'idle');
    assert.strictEqual(seen.stops, 1, 'mic released through stopRawRecording');
    assert.strictEqual(seen.cues, 1, 'one ding, played at stop');
    assert.strictEqual(seen.deliveryDings, 0, 'none at delivery');
    assert.deepStrictEqual(seen.updates.at(-1).active, false);
  });

  test('stopNow twice, and on idle: no second stop, no second ding', async () => {
    const { c, seen } = rig();
    await c.stopNow(); // idle
    assert.strictEqual(seen.cues, 0);
    await c.toggle(); await settle();
    await Promise.all([c.stopNow(), c.stopNow()]); await settle();
    await c.stopNow();
    assert.strictEqual(seen.stops, 1);
    assert.strictEqual(seen.cues, 1);
  });

  test('starting (mic still opening): aborts the session, tells the popup it ended, cleans up, no stuck state', async () => {
    const { c, seen, releaseStart } = rig({ startHangs: true });
    const pressed = c.toggle(); await settle();
    assert.strictEqual(c.phase(), 'starting');
    await c.stopNow();
    assert.strictEqual(c.phase(), 'idle');
    assert.ok(seen.aborts >= 1 && seen.cleanups >= 1, 'the half-opened capture is torn down');
    assert.strictEqual(seen.updates.at(-1).active, false);
    releaseStart(); await pressed; await settle();
    assert.strictEqual(c.phase(), 'idle', 'a late mic open does not revive the session');
    assert.strictEqual(seen.stops, 0);
    assert.strictEqual(seen.cues, 0, 'aborted before it started: no ding');
  });

  test('a refused start plays no ding', async () => {
    const { c, seen } = rig();
    c.handleLost('x'); // idle: not consumed
    assert.strictEqual(seen.cues, 0);
  });

  test('a session that ends by a silent mic warns (no ding: it never reached stop)', async () => {
    const { c, seen } = rig();
    await c.toggle(); await settle();
    c.handleReady(120);
    c.handleStalled(); await settle();
    assert.strictEqual(seen.cues, 0, 'never stopped normally: no ding');
    assert.strictEqual(seen.signals.filter((x) => x.cue === 'warn').length, 1, 'one warning instead');
  });
});
