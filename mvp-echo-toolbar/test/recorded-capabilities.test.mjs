/**
 * The capability lookup for a Recorded job is one pure registry read over its own channel, and it never fails
 * quietly: no answer, a refusal or a hang is an error (the recording is then kept), never a silent switch to
 * another decode path. A streaming recording has a budget: it stops feeding when told to.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert';
import { createRequire } from 'node:module';

const { getRecordedCapabilities } = await import('../app/renderer/app/recorded/capabilities.ts');
const { transcribeStreamed, transcribeRecording } = await import('../app/renderer/app/recorded/transcribe-recording.ts');
const require = createRequire(import.meta.url);
const registry = require('../app/stt/model-registry');

describe('getRecordedCapabilities', () => {
  const ok = { success: true, streaming: true, recorded: null, xRealtime: 0.46 };

  test('reads the registry answer', async () => {
    const asked = [];
    const caps = await getRecordedCapabilities({ recordedCapabilities: async (id) => { asked.push(id); return ok; } }, 'm1');
    assert.deepStrictEqual(caps, { streaming: true, recorded: null, xRealtime: 0.46 });
    assert.deepStrictEqual(asked, ['m1']);
  });

  test('no channel, a refusal, a nonsense answer or a hang is an error, never a default', async () => {
    await assert.rejects(getRecordedCapabilities({}, 'm'), /not available/);
    await assert.rejects(getRecordedCapabilities(undefined, 'm'), /not available/);
    await assert.rejects(getRecordedCapabilities({ recordedCapabilities: async () => ({ success: false, error: 'invalid model id' }) }, 'm'), /invalid model id/);
    await assert.rejects(getRecordedCapabilities({ recordedCapabilities: async () => null }, 'm'), /no answer/i);
    await assert.rejects(getRecordedCapabilities({ recordedCapabilities: async () => { throw new Error('ipc closed'); } }, 'm'), /ipc closed/);
    await assert.rejects(getRecordedCapabilities({ recordedCapabilities: () => new Promise(() => {}) }, 'm', 20), /recorded:capabilities/);
  });

  test('a speed that is not a positive number is none', async () => {
    for (const x of [0, -1, 'fast', null, undefined]) {
      const caps = await getRecordedCapabilities({ recordedCapabilities: async () => ({ ...ok, xRealtime: x }) }, 'm');
      assert.strictEqual(caps.xRealtime, null);
    }
  });

  test('main answers it from the registry row, in the same shape registry.capabilitiesFor gives (one code path)', async () => {
    const { createLiveIpc } = require('../app/main/live-ipc');
    const handlers = new Map();
    const live = createLiveIpc({
      engine: { state: { modelId: 'local-fast', engine: 'local' }, processPcm: async () => ({ success: true, text: '' }) },
      registry, setLiveActive() {}, sendToPopup() {}, ensurePopup: async () => ({ ok: true }), showPopupInactive() {},
      foreground: () => { throw new Error('a Recorded job must not wait on the foreground-window lookup'); },
      log() {},
    });
    live.register({ handle: (c, f) => handlers.set(c, f) });
    for (const row of registry.list()) {
      const reply = await handlers.get('recorded:capabilities')({}, row.id);
      assert.deepStrictEqual(reply, { success: true, ...registry.capabilitiesFor(row.id) }, row.id);
    }
    assert.strictEqual((await handlers.get('recorded:capabilities')({}, 42)).success, false);
    assert.deepStrictEqual(await handlers.get('recorded:capabilities')({}, 'a-server-model'), { success: true, ...registry.capabilitiesFor('a-server-model') });
  });
});

describe('a streaming recording has a budget', () => {
  const audio = (s) => new Float32Array(Math.round(s * 16000)).fill(0.1);

  test('it stops feeding the moment it is told to, and says so', async () => {
    let fed = 0; let stop = false;
    const feed = async (pcm) => { fed += pcm.length / 16000; if (fed >= 20) stop = true; return { text: 'x' }; };
    await assert.rejects(transcribeStreamed(audio(100), feed, 10, () => stop), /cancelled/);
    assert.strictEqual(fed, 20, 'two slices, then nothing more');
  });

  test('not told to: every slice goes through', async () => {
    let fed = 0;
    const { text } = await transcribeStreamed(audio(35), async (p) => { fed += p.length / 16000; return { text: `heard ${fed}` }; }, 10, () => false);
    assert.strictEqual(fed, 35);
    assert.strictEqual(text, 'heard 35');
  });

  test('transcribeRecording passes the stop test down', async () => {
    await assert.rejects(transcribeRecording(audio(30), { streaming: true, recorded: null }, { decode: async () => ({ text: '' }), feed: async () => ({ text: '' }), shouldStop: () => true }), /cancelled/);
  });
});
