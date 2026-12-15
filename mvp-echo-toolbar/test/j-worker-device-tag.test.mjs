/** Drift audit 9 — a transcription that fails during a device loss is tagged as the device's. */
import { test } from 'node:test';
import assert from 'node:assert';
import { spawn, fakeMachine, STORE_URLS } from '../testkit/worker-harness.mjs';

async function replyToFailedTranscribe({ lose }) {
  const m = fakeMachine();
  let calls = 0;
  m.createModel = async () => ({
    transcribe: async () => {
      if (calls++ === 0) return { utterance_text: '' }; // warmup
      // The failure arrives BEFORE the loss is reported.
      if (lose) setTimeout(() => m.loseDevice(), 20);
      throw new Error('mapAsync failed');
    },
  });
  const worker = spawn();
  const replies = [];
  worker.addEventListener('message', (e) => replies.push(e.data));
  worker.postMessage({ type: 'init', backend: 'webgpu-hybrid', encoderQuant: 'fp16', urls: STORE_URLS });
  const until = async (type) => {
    for (let i = 0; i < 200; i++) {
      const found = replies.find((r) => r.type === type);
      if (found) return found;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error(`no ${type} reply`);
  };
  await until('ready');
  worker.postMessage({ type: 'transcribe', audio: new Float32Array(1600), sampleRate: 16000 });
  return until('error');
}

const quiet = async (fn) => {
  const { error, warn, log } = console;
  Object.assign(console, { error() {}, warn() {}, log() {} });
  try { return await fn(); } finally { Object.assign(console, { error, warn, log }); }
};

test("a failure in flight during a loss carries phase 'device'", () => quiet(async () => {
  assert.strictEqual((await replyToFailedTranscribe({ lose: true })).phase, 'device');
}));

test('a failure with the device intact is not blamed on it', () => quiet(async () => {
  assert.strictEqual((await replyToFailedTranscribe({ lose: false })).phase, undefined);
}));
