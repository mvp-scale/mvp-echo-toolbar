// ORT-Web (wasm EP, node) through the same shared core, to check the web API path + 2-bit MatMulNBits. Counts only.
import fs from 'node:fs'; import path from 'node:path'; import { createRequire } from 'node:module';
import { FluidMiniModel, Tokenizer, parseNpy, readWav16k } from '../../../../app/stt/adapters/loaders/fluid-mini-ort.mjs';
const cache = process.argv[2]; const ort = createRequire(path.join(cache, 'nodeort/x.js'))('onnxruntime-web');
const d = path.join(cache, 'model'); const rd = (f) => fs.readFileSync(path.join(d, f));
const cfg = JSON.parse(rd('config.json')); const o = { executionProviders: ['wasm'], graphOptimizationLevel: 'all' };
const t0 = performance.now();
const encoder = await ort.InferenceSession.create(new Uint8Array(rd('encoder.onnx')), { ...o, externalData: [{ path: 'encoder.onnx.data', data: new Uint8Array(rd('encoder.onnx.data')) }] });
const mk = async (f) => ort.InferenceSession.create(new Uint8Array(rd(f)), o);
const m = new FluidMiniModel({ ort, cfg, filters: parseNpy(rd('mel_filters.npy')).data, tokenizer: new Tokenizer(JSON.parse(rd('tokenizer.json')), cfg), sessions: { encoder, frontend: await mk('frontend.onnx'), decoder: await mk('decoder.onnx'), joint: await mk('joint.onnx') } });
const loadMs = performance.now() - t0;
const r = await m.transcribe(readWav16k(fs.readFileSync(process.argv[3])), 16000);
const ref = fs.readFileSync(path.join(cache, 'out/ref.hyp.txt'), 'utf8');
console.log(JSON.stringify({ ep: 'ort-web 1.30.0 wasm (node)', loadMs: Math.round(loadMs), identicalToPython: r.text === ref, words: r.text.split(/\s+/).length, ms: Object.fromEntries(Object.entries(r.metrics).map(([k, v]) => [k, Math.round(v)])) }));
