/**
 * Cohere Transcribe 2 Nano (Cohere Labs, Apache-2.0; ONNX q4 export by ryusei-46, rev 6166e6d,
 * Apache-2.0) on ORT-Web. The pipeline (log-mel, tokenizer, KV-cache decode loop, 30 s windows)
 * is the shared port in `app/stt/adapters/loaders/cohere-ort.mjs`, the same code the CPU path
 * runs; this file only fetches the files and builds the two sessions.
 *
 * Spec urls: encoderUrl (encoder_q4.onnx), decoderUrl (decoder_q4.onnx), tokenizerUrl
 * (the tokenizer file). 4-bit MatMulNBits with fp32 activations: no shader-f16 needed, so there is
 * one variant. This is a GPU row: with any backend other than webgpu it resolves a structured
 * `model-unavailable` and never loads on wasm. The encoder runs on `webgpu` (a WebGPU device
 * must exist after session creation, else the load fails); the decoder runs on wasm unless
 * `loaderOptions.decoderEp` is 'webgpu' (GQA/MHA on the WebGPU EP is unproven here). The EPs
 * really used are returned on the loaded model as `eps`. Sessions are created one at a time (ORT-Web 1.30 stalls on concurrent
 * creation across EPs). One pass is capped at 30 s (ORT #33755 silent-zero). No dictated text
 * is logged.
 */
import { loadInPhases } from '../failure-kind';
import { CohereModel, Tokenizer, MAX_SINGLE_PASS_SECONDS } from '../../../../stt/adapters/loaders/cohere-ort.mjs';
import { acquireOrtDevice, assertSessionOnDevice, gpuSessionOptions, releaseOrtDevice, type OrtDevice } from '../ort-device';
import { limitsModeOf } from './limits-mode';
import type { LoadResult, LoadSpec, LoadedModel, LoaderEnv, WebGpuLoader } from './types';

const REQUIRED = ['encoderUrl', 'decoderUrl', 'tokenizerUrl'] as const;
type Assets = Record<(typeof REQUIRED)[number], Uint8Array>;

async function fetchBytes(url: string, file: string, env: LoaderEnv): Promise<Uint8Array> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`fetch ${file}: HTTP ${res.status}`);
  const total = Number(res.headers.get('content-length')) || 0;
  if (!res.body) return new Uint8Array(await res.arrayBuffer());
  const reader = res.body.getReader();
  const parts: Uint8Array[] = []; let loaded = 0; let lastPct = -1;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value); loaded += value.length;
    const pct = total ? Math.round((loaded / total) * 100) : 0;
    if (pct !== lastPct) { lastPct = pct; env.onProgress({ file, loaded, total, pct }); }
  }
  const out = new Uint8Array(loaded); let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

/** Test seam: the one place the runtime is imported. */
export const deps: { importOrt: () => Promise<any> } = { importOrt: () => import('onnxruntime-web') };

/** What the loaded model really runs on; read by the self-test and the lab, never hidden. */
export interface CohereEps { encoder: 'webgpu'; decoder: 'wasm' | 'webgpu' }

async function load(spec: LoadSpec, env: LoaderEnv): Promise<LoadResult> {
  // A GPU row never loads on wasm silently (the WebGPU EP can fall back without saying so).
  if (!env.backend || !env.backend.startsWith('webgpu')) {
    return { ok: false, code: 'model-unavailable', error: `the GPU row needs the WebGPU backend (got "${String(env.backend)}"); it does not load on wasm` };
  }
  const missing = REQUIRED.filter((k) => !spec.urls?.[k]);
  if (missing.length) return { ok: false, code: 'not-installed', error: `model files missing for: ${missing.join(', ')}` };
  const decoderEp: CohereEps['decoder'] = spec.loaderOptions?.decoderEp === 'webgpu' ? 'webgpu' : 'wasm';
  let adopted: LoadedModel | null = null;
  let devHolder: OrtDevice | null = null;

  const model = await loadInPhases<Assets, CohereModel>({
    deviceLost: () => env.loss.wasLost(),
    fetch: async () => {
      const a = {} as Assets;
      for (const k of REQUIRED) a[k] = await fetchBytes(spec.urls[k], k, env);
      return a;
    },
    createSession: async (assets) => {
      const a = assets as Assets;
      await env.watchGpuDevice(); // armed first: a loss here must not read as capability
      const mod: any = await deps.importOrt();
      const ort = mod.default ?? mod;
      const dev = await acquireOrtDevice({ limitsMode: limitsModeOf(spec) });
      const opts = (ep: 'webgpu' | 'wasm') => ({ ...(ep === 'webgpu' ? gpuSessionOptions(dev) : { executionProviders: ['wasm'] }), graphOptimizationLevel: 'all' });
      const encoder = await ort.InferenceSession.create(a.encoderUrl, opts('webgpu'));
      devHolder = dev; // ORT-Web 1.30.0 sets no ort.env.webgpu.device when handed one; the warmup proves the device saw work.
      const decoder = await ort.InferenceSession.create(a.decoderUrl, opts(decoderEp));
      return new CohereModel({
        ort, encoder, decoder,
        tokenizer: new Tokenizer(JSON.parse(new TextDecoder().decode(a.tokenizerUrl))),
        maxPassSeconds: MAX_SINGLE_PASS_SECONDS,
      });
    },
    warmup: async (m) => {
      adopted = wrap(m, devHolder);
      env.adopt(adopted);
      // Low noise (above the silence gate) so the shaders compile; the text is discarded.
      let s = 7; const noise = new Float32Array(16000 * 2);
      for (let i = 0; i < noise.length; i++) { s = (s * 1103515245 + 12345) & 0x7fffffff; noise[i] = 0.02 * (s / 0x7fffffff - 0.5); }
      await m.transcribe(noise, 16000);
      if (devHolder) assertSessionOnDevice(devHolder, 'the encoder');
    },
  });
  const eps: CohereEps = { encoder: 'webgpu', decoder: decoderEp };
  const out = adopted ?? wrap(model, devHolder);
  return { ok: true, model: Object.assign(out, { eps }) };
}

function wrap(m: CohereModel, dev: OrtDevice | null = null): LoadedModel {
  let busy: Promise<unknown> = Promise.resolve(); // Asyncify builds: one run() at a time per session
  return {
    async release() {
      for (const x of [(m as any).encoder, (m as any).decoder]) { try { await x?.release?.(); } catch { /* best effort */ } }
      releaseOrtDevice(dev);
    },
    reset() { /* the KV cache lives inside one pass; nothing is kept between calls */ },
    transcribe(audio, sampleRate) {
      const run = busy.then(async () => {
        const t0 = performance.now();
        const r = await m.transcribe(audio, sampleRate);
        return { text: r.text, metrics: r.metrics, processingTimeMs: Math.round(performance.now() - t0) };
      });
      busy = run.catch(() => undefined);
      return run;
    },
  };
}

/** Not in the loader table yet: the registry row and `index.ts` entry are the captain's. */
export const cohere: WebGpuLoader = { name: 'cohere', runtime: true, loadProof: { kind: 'differential' }, load };
