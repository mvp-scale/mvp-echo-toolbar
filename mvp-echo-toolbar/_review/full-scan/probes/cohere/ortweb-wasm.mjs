// Same shared core on onnxruntime-web (wasm EP, node): checks the web API path, zero-length past tensors, 4-bit MatMulNBits. Counts only.
import fs from 'node:fs'; import path from 'node:path'; import { createRequire } from 'node:module'; import { pathToFileURL, fileURLToPath } from 'node:url';
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const [ortDir, dir] = process.argv.slice(2);
const ort = createRequire(path.join(ortDir, 'x.js'))('onnxruntime-web');
const core = await import(pathToFileURL(REPO + '/app/stt/adapters/loaders/cohere-ort.mjs'));
const { readWav16k } = await import(pathToFileURL(REPO + '/app/stt/adapters/loaders/fluid-mini-ort.mjs'));
const W = await import(pathToFileURL(REPO + '/scripts/wine-check.mjs'));
const o = { executionProviders: ['wasm'], graphOptimizationLevel: 'all' }; const rd = (f) => new Uint8Array(fs.readFileSync(path.join(dir, f)));
let t0 = performance.now();
const encoder = await ort.InferenceSession.create(rd('onnx/encoder_q4.onnx'), o); const decoder = await ort.InferenceSession.create(rd('onnx/decoder_q4.onnx'), o);
const m = new core.CohereModel({ ort, encoder, decoder, tokenizer: new core.Tokenizer(JSON.parse(fs.readFileSync(path.join(dir, 'tokenizer.json'), 'utf8'))) });
const loadMs = Math.round(performance.now() - t0);
const a = readWav16k(rd2(REPO + '/test/fixtures/wine-ref/ref.wav')); function rd2(p) { return new Uint8Array(fs.readFileSync(p)); }
t0 = performance.now(); const r = await m.transcribe(a, 16000);
const ref = fs.readFileSync(REPO + '/test/fixtures/wine-ref/ref.txt', 'utf8');
console.log(JSON.stringify({ ep: 'ort-web ' + ort.env.versions?.web + ' wasm (node, Linux)', loadMs, ms: Math.round(performance.now() - t0), refWer: +W.wer(ref, r.text).toFixed(3), metrics: r.metrics }));
