#!/usr/bin/env node
/**
 * Probe: does the batched decode (webgpu/loaders/batched-tdt.ts) say exactly what parakeet.js 1.4.4 says
 * one window at a time, with real model files, on ONNX Runtime's WASM provider? Not a WebGPU run: the
 * app's own first-batch check covers the GPU. Spoken text is compared, never printed.
 * Exit 0 = identical, 1 = a difference, 2 = a file is missing.
 *
 *   node --import ./testkit/register-ts.mjs scripts/batched-parity-probe.mjs --encoder <onnx> \
 *     --decoder <onnx> --vocab <vocab.txt> [--encoder-data <file>] [--batch 8] <16 kHz mono wav>...
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as ort from 'onnxruntime-web';
import { ParakeetModel, JsPreprocessor } from 'parakeet.js';
import { ParakeetTokenizer } from '../node_modules/parakeet.js/src/tokenizer.js';

const { decodeBatched } = await import('../app/renderer/app/webgpu/loaders/batched-tdt.ts');

const opts = {};
const wavs = [];
for (let i = 2; i < process.argv.length; i++) {
  const a = process.argv[i];
  if (a.startsWith('--')) opts[a.slice(2)] = process.argv[++i];
  else wavs.push(a);
}
for (const f of [opts.encoder, opts.decoder, opts.vocab, ...wavs]) {
  if (!f || !fs.existsSync(f)) { console.error(`missing: ${f}`); process.exit(2); }
}
if (wavs.length < 2) { console.error('need two or more wav files'); process.exit(2); }

function readWav(file) {
  const b = fs.readFileSync(file);
  let at = 12;
  while (b.toString('ascii', at, at + 4) !== 'data') at += 8 + b.readUInt32LE(at + 4);
  const n = Math.min(b.readUInt32LE(at + 4), b.length - at - 8) >> 1;
  return Float32Array.from({ length: n }, (_v, i) => b.readInt16LE(at + 8 + 2 * i) / 32768);
}
const join = (...p) => { const out = new Float32Array(p.reduce((n, x) => n + x.length, 0)); let at = 0; for (const x of p) { out.set(x, at); at += x.length; } return out; };

const clips = wavs.map(readWav);
const batchSize = Number(opts.batch || 8);
// Unequal windows, the shape of a recorded run: the clips, then neighbours joined.
const windows = [...clips];
for (let i = 0; windows.length < batchSize; i++) windows.push(join(clips[i % clips.length], clips[(i + 1) % clips.length]));

ort.env.wasm.numThreads = Math.min(8, os.cpus().length);
const session = (file, extra = {}) => ort.InferenceSession.create(new Uint8Array(fs.readFileSync(file)), { executionProviders: ['wasm'], ...extra });
const external = opts['encoder-data']
  ? { externalData: [{ path: path.basename(opts['encoder-data']), data: new Uint8Array(fs.readFileSync(opts['encoder-data'])) }] }
  : {};
const id2token = [];
for (const line of fs.readFileSync(opts.vocab, 'utf8').split(/\r?\n/).filter(Boolean)) {
  const [tok, id] = line.split(/\s+/);
  id2token[Number(id)] = tok;
}
const log = console.log;
const raw = new ParakeetModel({
  tokenizer: new ParakeetTokenizer(id2token), encoderSession: await session(opts.encoder, external),
  joinerSession: await session(opts.decoder), preprocessor: new JsPreprocessor({ nMels: 128 }), ort, nMels: 128,
});
console.log = () => {}; // the library logs per call

const shape = (r) => JSON.stringify([r.text, (r.words ?? []).map((w) => [w.text, w.start_time, w.end_time])]);
const singles = [];
let t0 = performance.now();
for (const w of windows) {
  const r = await raw.transcribe(w, 16000, { returnTimestamps: true, returnConfidences: true, enableProfiling: false });
  singles.push({ text: r.utterance_text, words: r.words });
}
const singleMs = performance.now() - t0;
log(`windows: ${windows.map((w) => (w.length / 16000).toFixed(1)).join(' ')} s; words: ${singles.map((s) => s.words.length).join(' ')}`);
log(`batch 1: ${Math.round(singleMs)} ms`);

let failed = 0;
for (const n of [2, 4, batchSize].filter((v, i, a) => v <= windows.length && a.indexOf(v) === i)) {
  const got = [];
  t0 = performance.now();
  for (let i = 0; i < windows.length; i += n) got.push(...await decodeBatched(raw, windows.slice(i, i + n), true));
  const ms = performance.now() - t0;
  const same = got.filter((r, i) => shape(r) === shape(singles[i])).length;
  const textSame = got.filter((r, i) => r.text === singles[i].text).length;
  failed += windows.length - same;
  log(`batch ${n}: ${same}/${windows.length} identical (text and word times), ${textSame}/${windows.length} text, ${Math.round(ms)} ms`);
}
process.exit(failed ? 1 : 0);
