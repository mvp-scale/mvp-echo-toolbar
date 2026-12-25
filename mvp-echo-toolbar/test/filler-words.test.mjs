/** "uh" and "um" are removed, and nothing else, in recordings and in live typing. */
import { test } from 'node:test';
import assert from 'node:assert';
const { removeFillers } = await import('../app/stt/filler-words.mjs');
const { createKeptRecording, runRecordingJob } = await import('../app/renderer/app/recording-job.ts');
const { createLiveSession } = await import('../app/renderer/app/live/live-session.ts');
const { liveConfigFor } = await import('../app/renderer/app/live/live-config.ts');
const { energyVad } = await import('../app/renderer/app/live/vad.ts');

test('removes uh and um, with their commas, and mends capitals and full stops', () => {
  for (const [said, want] of [
    ['Um, so I think we should uh send it.', 'So I think we should send it.'],
    ['I went to the store, um, yesterday.', 'I went to the store, yesterday.'],
    ['It was good. Uh, they want to start.', 'It was good. They want to start.'],
    ['I went to the store, um.', 'I went to the store.'],
    ['Can you uh?', 'Can you?'],
    ['Ummm uhhh hello', 'Hello'],
    ['um hello', 'hello'],
    ['Um.', ''],
    ['uh um uh', ''],
  ]) assert.strictEqual(removeFillers(said), want, said);
});

test('leaves everything else exactly as it was', () => {
  for (const said of ['Uh-huh, that works.', 'Uh-oh.', 'uh-uh', 'mhm', 'Hmm.', 'Ah, I see.', 'The UM team', 'umbrella', 'maximum', 'I I had had  two\nlines', 'very, very good', '']) {
    assert.strictEqual(removeFillers(said), said);
  }
});

test('live: words already typed never change, whatever follows', () => {
  const bank = ['Um,', 'uh', 'um.', 'Uh?', 'so', 'I', 'store,', 'done.', 'they', 'uh-huh', 'ummm…'];
  let seed = 7;
  const next = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  for (let n = 0; n < 2000; n++) {
    const words = Array.from({ length: 12 }, () => bank[Math.floor(next() * bank.length)]);
    const full = removeFillers(words.join(' '), { appendOnly: true });
    for (let i = 0; i <= words.length; i++) {
      const part = removeFillers(words.slice(0, i).join(' '), { appendOnly: true });
      assert.ok(full.startsWith(part), `${words.join(' ')} @${i}`);
    }
  }
});

const job = (text) => {
  const copied = []; let decodes = 0;
  return runRecordingJob({ plan: { modelId: 'm' }, language: 'en', durationSec: 1, mutedMs: 0, pcm: new Float32Array(16000).fill(0.2) }, {
    kept: createKeptRecording({ onChange: () => {} }), isStale: () => false, isOrchestratorReady: () => true,
    transcribePcm: async () => { decodes++; return { text }; }, processAudio: async () => ({}),
    copyToClipboard: async (t) => { copied.push(t); return { success: true }; }, onTimeout: () => {},
  }).then((outcome) => ({ outcome, copied, decodes }));
};

test('a GPU recording is copied without fillers', async () => {
  const { outcome, copied } = await job('Um, hello uh there.');
  assert.deepStrictEqual(copied, ['Hello there.']);
  assert.strictEqual(outcome.text, 'Hello there.');
});

test('only "um": nothing heard, the clipboard is untouched and it is not decoded twice', async () => {
  const { outcome, copied, decodes } = await job('Um.');
  assert.strictEqual(outcome.status, 'empty');
  assert.deepStrictEqual(copied, []);
  assert.strictEqual(decodes, 1);
});

test('a live session shows and returns text without fillers', async () => {
  const views = [];
  const said = 'Um, we should uh send it. Uh, today'.split(' ');
  let n = 0;
  const s = createLiveSession({
    cfg: liveConfigFor('local'), vad: energyVad(), to16k: async (p) => p, onTerminal: () => {}, log: () => {},
    readRaw: (a, b) => ({ pcm: new Float32Array(Math.round((b - a) * 16000)).fill(0.1), rate: 16000 }),
    transcribe: async (_p, c) => ({ ok: true, text: said.slice(0, c.final ? said.length : ++n).join(' ') }),
    publish: (v) => views.push(v),
  });
  for (let t = 1; t <= 60; t++) { s.onAudio(t / 10); for (let i = 0; i < 40; i++) await new Promise((r) => setImmediate(r)); }
  const { text } = await s.stop({ pcm16k: new Float32Array(96000).fill(0.1) });
  assert.strictEqual(text, 'We should send it. Today');
  assert.ok(n > 4);
  assert.ok(views.some((v) => v.active && v.committed), 'words were released before the stop');
  for (const v of views) { assert.ok(text.startsWith(v.committed)); assert.doesNotMatch(`${v.committed} ${v.tentative}`, /\bu[hm]+\b/i); }
});
