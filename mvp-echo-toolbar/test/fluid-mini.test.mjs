/**
 * Fluid Mini port: the pure parts of the shared core. Everything here runs on a clean machine;
 * nothing skips. The model-run checks are test/fluid-mini-load.test.mjs (real load(), stub ORT)
 * and test/realpath/fluid-mini.realpath.mjs (real ORT-Web session, fetched model, WER). The
 * Python-reference parity dump is a probe (_review/full-scan/probes/fluid-mini/README.md), not a test.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as core from '../app/stt/adapters/loaders/fluid-mini-ort.mjs';

const CFG = {
  vocab_size: 8193, blank_token_id: 8192, pad_token_id: 2, eos_token_id: 3, durations: [0, 1, 2, 3, 4],
  max_symbols_per_step: 10, decoder_layers: 2, decoder_hidden_size: 640, encoder_hidden_size: 1024,
  sampling_rate: 16000, n_fft: 512, hop_length: 160, win_length: 400, preemphasis: 0.97, num_mel_bins: 128,
  max_single_pass_seconds: 40.0, subsampling_kernel: 3, subsampling_stride: 2, subsampling_layers: 3,
  frontend_chunk_frames: 50,
};

test('subsampled frame count matches the reference formula', () => {
  assert.equal(core.subsampled(663, CFG), 83);
  assert.equal(core.subsampled(1, CFG), 1);
});

test('frontend chunk plan covers every output frame once, with one frame of context', () => {
  const plan = core.frontendPlan(2000, CFG);
  const total = core.subsampled(2000, CFG);
  assert.equal(plan.reduce((n, c) => n + (c.b - c.a), 0), total);
  assert.equal(plan[0].s, 0);
  assert.equal(plan[1].s, 8 * (plan[1].a - 1));
  assert.equal(plan[1].skip, 1);
  assert.ok(plan.at(-1).e <= 2000);
});

test('tokenizer drops blank/special ids and the leading space', () => {
  const tok = new core.Tokenizer({ model: { vocab: { '▁Hi': 5, '▁there': 6 } }, added_tokens: [{ id: 3, content: '<eos>', special: true }], decoder: { replacement: '▁' } }, CFG);
  assert.equal(tok.decode([5, 6, 3, 8192]), 'Hi there');
});

test('greedy TDT: blank+duration 0 advances one frame, stops at the end', async () => {
  const enc = { data: new Float32Array(4 * 1024), frames: 4 };
  let calls = 0;
  const tokens = await core.greedyTdt(enc, 4, CFG, {
    decode: async () => ({ out: new Float32Array(640), h: null, c: null }),
    joint: async () => { calls++; const l = new Float32Array(8198); l[8192] = 1; l[8193] = 1; return l; },
  });
  assert.equal(tokens.length, 4);
  assert.equal(calls, 4);
});

test('long audio is cut in quiet places into pieces within the single-pass limit', () => {
  const n = 16000 * 100; const wav = new Float32Array(n).fill(0.1);
  for (let i = 16000 * 30; i < 16000 * 31; i++) wav[i] = 0;
  const pieces = core.splitLong(wav, CFG);
  assert.ok(pieces.length >= 3);
  assert.equal(pieces.reduce((a, p) => a + p.length, 0), n);
  assert.ok(pieces.every((p) => p.length <= 40 * 16000));
});

test('GPU loader source: required spec keys, 30 s cap, no concurrent creation, no logging', () => {
  const src = fs.readFileSync(new URL('../app/renderer/app/webgpu/loaders/fluid-mini.ts', import.meta.url), 'utf8');
  for (const k of ['frontendUrl', 'encoderUrl', 'encoderDataUrl', 'decoderUrl', 'jointUrl', 'tokenizerUrl', 'configUrl', 'melFiltersUrl']) assert.ok(src.includes(`'${k}'`), k);
  assert.match(src, /GPU_PASS_SECONDS = 30/);
  assert.ok(!/Promise\.all/.test(src), 'no concurrent session creation');
  assert.ok(!/console\.(log|info|warn)/.test(src), 'no logging of dictated text');
  assert.ok(!/cdn\.jsdelivr|https?:\/\//.test(src.replace(/\/\*[\s\S]*?\*\//g, '')), 'no CDN or network address in the loader');
});
