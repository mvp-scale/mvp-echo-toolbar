/** The speech gate exists twice (main is CommonJS, the renderer ESM): the two must agree. */
import { test } from 'node:test';
import assert from 'node:assert';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const main = require('../app/stt/speech-gate.js');
const renderer = await import('../app/renderer/app/webgpu/speech-gate.ts');

const tone = (amp, n = 8000) => Float32Array.from({ length: n }, (_, i) => amp * Math.sin(i / 7));
const clips = {
  silence: new Float32Array(16000),
  empty: new Float32Array(0),
  quiet: tone(0.004),
  atThreshold: new Float32Array(1600).fill(main.SPEECH_RMS_THRESHOLD),
  speech: tone(0.1),
  lateSpeech: Float32Array.from([...new Float32Array(16000), ...tone(0.1, 800)]),
};

test('both gates answer the same for every clip', () => {
  assert.strictEqual(renderer.SPEECH_RMS_THRESHOLD, main.SPEECH_RMS_THRESHOLD);
  for (const [name, pcm] of Object.entries(clips)) {
    assert.deepStrictEqual(renderer.gateSpeech(pcm), main.gateSpeech(pcm), name);
  }
  assert.strictEqual(main.gateSpeech(clips.silence).speech, false);
  assert.strictEqual(main.gateSpeech(clips.speech).speech, true);
});

test('a PCM16 WAV round-trips through the reader; anything else is null', () => {
  const { encodeWav16 } = require('../app/stt/wav-encode.js');
  const read = main.readWavPcm16(Buffer.from(encodeWav16(clips.speech, 16000)));
  assert.strictEqual(read.sampleRate, 16000);
  assert.strictEqual(read.pcm.length, clips.speech.length);
  assert.strictEqual(main.readWavPcm16(Buffer.from('not a wav')), null);
});
