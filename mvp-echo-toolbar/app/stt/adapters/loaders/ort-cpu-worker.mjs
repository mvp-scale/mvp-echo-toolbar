/**
 * Worker thread for the ORT CPU loaders (Cohere Nano, Fluid Mini): ONNX Runtime Web's WASM CPU EP, so
 * the packaged Windows exe needs no native onnxruntime binary. One model stays loaded in this worker
 * between dictations. Messages in:  {op:'transcribe', id, audioPath}
 * Messages out: {type:'ready', loadMs, ep, ortVersion} once, then {type:'result', id, text, ms}
 * or {type:'error', id?, error}. Dictated text is only ever returned, never logged.
 *
 * File roles come from the registry row (the `arg` of each file), so no model file name lives here.
 */
import { parentPort, workerData } from 'node:worker_threads';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const { kind, files, threads, ortEntry, ortDir } = workerData;
const require = createRequire(import.meta.url);
const send = (m) => parentPort.postMessage(m);
const bytes = (p) => new Uint8Array(fs.readFileSync(p));

async function load() {
  const t0 = performance.now();
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(ortDir) && !/^file:/i.test(ortDir)) throw new Error('ORT wasm folder must be local');
  const ort = require(ortEntry);
  // This app's own copy, never a CDN. A Windows path (C:\...) is not a valid ESM import specifier, so give ORT a file: URL.
  ort.env.wasm.wasmPaths = /^file:/i.test(ortDir) ? ortDir : pathToFileURL(ortDir).href.replace(/\/?$/, '/');
  ort.env.wasm.numThreads = Math.max(1, threads | 0);
  ort.env.wasm.proxy = false;
  const fluid = await import('./fluid-mini-ort.mjs'); // also holds the shared WAV reader
  const opts = { executionProviders: ['wasm'], graphOptimizationLevel: 'all' };
  let model;
  if (kind === 'cohere') {
    const core = await import('./cohere-ort.mjs');
    const encoder = await ort.InferenceSession.create(bytes(files.encoder), opts);
    const decoder = await ort.InferenceSession.create(bytes(files.decoder), opts);
    const tokenizer = new core.Tokenizer(JSON.parse(fs.readFileSync(files.tokens, 'utf8')));
    model = new core.CohereModel({ ort, encoder, decoder, tokenizer });
  } else if (kind === 'fluid-mini') {
    const cfg = JSON.parse(fs.readFileSync(files.config, 'utf8'));
    const filters = fluid.parseNpy(bytes(files['mel-filters'])).data;
    const tokenizer = new fluid.Tokenizer(JSON.parse(fs.readFileSync(files.tokens, 'utf8')), cfg);
    // One session at a time (the lab saw stalls when several are created together).
    const frontend = await ort.InferenceSession.create(bytes(files.frontend), opts);
    const dataPath = `${files.encoder}.data`; // ORT's convention: the graph's external data sits beside it
    const encoder = await ort.InferenceSession.create(bytes(files.encoder), {
      ...opts, externalData: [{ path: path.basename(dataPath), data: bytes(dataPath) }],
    });
    const decoder = await ort.InferenceSession.create(bytes(files.decoder), opts);
    const joint = await ort.InferenceSession.create(bytes(files.joint), opts);
    model = new fluid.FluidMiniModel({ ort, cfg, filters, tokenizer, sessions: { frontend, encoder, decoder, joint } });
  } else {
    throw new Error(`unknown ORT CPU model kind ${String(kind).slice(0, 40)}`);
  }
  return { model, readWav: fluid.readWav16k, loadMs: Math.round(performance.now() - t0), ortVersion: ort.env.versions && ort.env.versions.web };
}

let ctx;
try {
  ctx = await load();
  send({ type: 'ready', loadMs: ctx.loadMs, ep: 'wasm', ortVersion: ctx.ortVersion || null });
} catch (e) {
  send({ type: 'error', error: `load failed: ${String((e && e.message) || e).slice(0, 200)}` });
}

parentPort.on('message', async (m) => {
  if (!m || m.op !== 'transcribe' || !ctx) return;
  const t0 = performance.now();
  try {
    const wav = ctx.readWav(bytes(m.audioPath));
    const r = await ctx.model.transcribe(wav, 16000);
    send({ type: 'result', id: m.id, text: r.text || '', ms: Math.round(performance.now() - t0) });
  } catch (e) {
    send({ type: 'error', id: m.id, error: `decode failed: ${String((e && e.message) || e).slice(0, 200)}` });
  }
});
