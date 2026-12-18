/**
 * Cactus Whistle on ORT-Web. The pipeline (mel, tokenizer, engram lookup, greedy decode, ORT
 * backend, pack expansion) is vendored, Apache-2.0, from mrfakename/whistle-ONNX rev 14fc92c
 * (see ./whistle-vendor/NOTICE). This file fetches the files, expands the compact pack into
 * the ONNX external-data buffers, builds two sessions and runs windows of at most 30 s.
 *
 * Spec urls: packUrl (the pack), encoderUrl (the fp32 or fp16 encoder graph),
 * decoderUrl (the decoder graph, always fp32). The registry variant ("fp16" | "fp32") names
 * which encoder graph encoderUrl is; no .onnx.data file is downloaded, the pack makes them.
 * Encoder on `webgpu` when env.backend is webgpu-hybrid, else wasm; decoder on wasm (one
 * token per step beats WebGPU dispatch cost). Sessions are created one at a time (ORT-Web
 * 1.30 stalls on concurrent creation across EPs). One pass is capped at 30 s (the vendor
 * limit, and ORT #33755 silent-zero on large tensors). No dictated text is logged.
 */
import { loadInPhases } from '../failure-kind';
import { parsePack, buildModelData } from './whistle-vendor/pack.mjs';
import { Tokenizer, Engram, transcribe } from './whistle-vendor/whistle.mjs';
import { OrtBackend } from './whistle-vendor/backend.mjs';
import { acquireOrtDevice, assertSessionOnDevice, gpuSessionOptions, releaseOrtDevice, type OrtDevice } from '../ort-device';
import { gateSpeech } from '../speech-gate';
import { limitsModeOf } from './limits-mode';
import type { LoadResult, LoadSpec, LoadedModel, LoaderEnv, WebGpuLoader } from './types';

const REQUIRED = ['packUrl', 'encoderUrl', 'decoderUrl'] as const;
const RATE = 16000;
export const GPU_PASS_SECONDS = 30;
const SILENCE_RMS = 1e-3;

/** The encoder graph to use: fp16 only when asked for and the adapter has shader-f16. */
export function graphPlan(quant: 'fp16' | 'fp32', hasShaderF16: boolean): { encoder: 'fp16' | 'fp32'; decoder: 'fp32' } {
  return { encoder: quant === 'fp16' && hasShaderF16 ? 'fp16' : 'fp32', decoder: 'fp32' };
}

export function resampleTo16k(audio: Float32Array, rate: number): Float32Array {
  if (rate === RATE) return audio;
  const n = Math.max(0, Math.floor((audio.length * RATE) / rate));
  const out = new Float32Array(n);
  const k = rate / RATE;
  for (let i = 0; i < n; i++) {
    const p = i * k, j = Math.floor(p), f = p - j;
    out[i] = audio[j] * (1 - f) + (audio[Math.min(j + 1, audio.length - 1)] ?? 0) * f;
  }
  return out;
}

/**
 * Whistle rescales every clip so its loud blocks sit at RMS 0.1, which turns digital silence
 * or room hiss into speech-like features and makes it write words. Gate on the 99th-percentile
 * 20 ms block RMS, the same statistic the model's own gain uses.
 */
export function isSilent(pcm: Float32Array, rate = RATE): boolean {
  const blk = Math.max(1, Math.round(rate / 50));
  const n = Math.floor(pcm.length / blk);
  if (n === 0) return true;
  const rms = new Float64Array(n);
  for (let c = 0; c < n; c++) {
    let s = 0;
    for (let i = c * blk; i < (c + 1) * blk; i++) s += pcm[i] * pcm[i];
    rms[c] = Math.sqrt(s / blk);
  }
  rms.sort();
  return rms[Math.floor((n - 1) * 0.99)] < SILENCE_RMS;
}

/** Windows `[start, end)` of at most `maxSec` each, cut at the quietest 20 ms block in the last 6 s. */
export function planWindows(pcm: Float32Array, rate: number, maxSec: number): Array<[number, number]> {
  const max = Math.round(rate * maxSec), look = Math.round(rate * 6), blk = Math.round(rate / 50);
  const out: Array<[number, number]> = [];
  let pos = 0;
  while (pcm.length - pos > max) {
    let best = pos + max, bestE = Infinity;
    for (let s = pos + max - look; s + blk <= pos + max; s += blk) {
      let e = 0;
      for (let i = s; i < s + blk; i++) e += pcm[i] * pcm[i];
      if (e < bestE) { bestE = e; best = s + (blk >> 1); }
    }
    out.push([pos, best]);
    pos = best;
  }
  out.push([pos, pcm.length]);
  return out;
}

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


type Assets = Record<(typeof REQUIRED)[number], Uint8Array>;
interface Built { backend: any; ctx: any; encEp: 'webgpu' | 'wasm'; encPrec: 'fp16' | 'fp32'; sessions: any[]; dev: OrtDevice | null }

/** What really ran, read after the sessions exist (never just what was requested). */
export interface WhistleEps { encoder: 'webgpu' | 'wasm'; decoder: 'wasm' }
export type WhistleLoaded = LoadedModel & { executionProviders: WhistleEps; encoderPrecision: 'fp16' | 'fp32' };

// Test seam only: lets a unit test hand the loader a stub ORT. Null in the app.
let ortOverride: any = null;
export function __setOrtForTest(ort: any): void { ortOverride = ort; }

function warmupAudio(): Float32Array { // 1.5 s of quiet noise so every shader compiles once
  const x = new Float32Array(24000); let s = 1;
  for (let i = 0; i < x.length; i++) { s = (s * 16807) % 2147483647; x[i] = (s / 2147483647 - 0.5) * 0.01; }
  return x;
}

async function load(spec: LoadSpec, env: LoaderEnv): Promise<LoadResult> {
  const missing = REQUIRED.filter((k) => !spec.urls?.[k]);
  if (missing.length) return { ok: false, code: 'not-installed', error: `model files missing for: ${missing.join(', ')}` };
  const gpu = env.backend.startsWith('webgpu');
  const want: 'fp16' | 'fp32' = (spec.variant ?? env.encoderQuant) === 'fp16' ? 'fp16' : 'fp32';
  if (want === 'fp16' && !gpu) return { ok: false, code: 'model-unavailable', error: 'the fp16 encoder needs a GPU adapter with shader-f16' };
  // One device, made by the shared helper (adapter-max limits, refuses no/software adapter); the encoder session is created on it.
  let dev: OrtDevice | null = null;
  if (gpu) {
    try { dev = await acquireOrtDevice({ limitsMode: limitsModeOf(spec) }); } catch (e: any) {
      return { ok: false, code: 'model-unavailable', error: String(e?.message ?? e) };
    }
    if (want === 'fp16' && !dev.shaderF16) {
      releaseOrtDevice(dev);
      return { ok: false, code: 'model-unavailable', error: 'the fp16 encoder needs a GPU adapter with shader-f16' };
    }
  }
  let adopted: WhistleLoaded | null = null;

  const built = await loadInPhases<Assets, Built>({
    deviceLost: () => env.loss.wasLost(),
    fetch: async () => {
      const a = {} as Assets;
      for (const k of REQUIRED) a[k] = await fetchBytes(spec.urls[k], k, env);
      return a;
    },
    createSession: async (assets) => {
      const a = assets as Assets;
      if (gpu) await env.watchGpuDevice(); // armed first: a loss here must not read as capability
      const mod: any = ortOverride ?? await import('onnxruntime-web');
      const ort = mod.default ?? mod;
      ort.env.wasm.numThreads = (self as any).crossOriginIsolated
        ? Math.min(4, (navigator as any).hardwareConcurrency || 4) : 1;
      const packBuf = a.packUrl.buffer.slice(a.packUrl.byteOffset, a.packUrl.byteOffset + a.packUrl.length) as ArrayBuffer;
      const pack = parsePack(packBuf);
      const man = pack.man;
      const fb = new Float32Array(pack.buf.slice(pack.base + man.melfb.src, pack.base + man.melfb.src + 257 * 80 * 4));
      const ctx = { tok: new Tokenizer(man.tok), fb, engram: new Engram(pack) };
      const encName = want === 'fp16' ? 'encoder_fp16' : 'encoder';
      const opts = (gpuDev: OrtDevice | null, name: string) => ({
        ...(gpuDev ? gpuSessionOptions(gpuDev) : { executionProviders: ['wasm'] }), graphOptimizationLevel: 'all',
        externalData: [{ path: `${name}.onnx.data`, data: buildModelData(pack, name) }],
      });
      // one at a time, encoder first
      const enc = await ort.InferenceSession.create(a.encoderUrl, opts(dev, encName));
      // ORT-Web 1.30.0 leaves `ort.env.webgpu.device` unset when it is handed a device, so the old env check cannot prove
      // the encoder is on the GPU. The proof is in warmup: the device we made must have seen buffers and submits.
      const encEp: 'webgpu' | 'wasm' = gpu ? 'webgpu' : 'wasm';
      const dec = await ort.InferenceSession.create(a.decoderUrl, opts(null, 'decoder'));
      return { backend: new OrtBackend(ort, enc, dec), ctx, encEp, encPrec: want, sessions: [enc, dec], dev };
    },
    warmup: async (b) => {
      adopted = wrap(b);
      env.adopt(adopted);
      await transcribe(b.backend, b.ctx, warmupAudio(), { language: 'en', maxTokens: 4 });
      if (dev) {
        try { assertSessionOnDevice(dev, 'the encoder'); } catch (e) { try { b.backend.release(); } catch { /* best effort */ } throw e; }
      }
    },
  });
  return { ok: true, model: adopted ?? wrap(built) };
}

function wrap(b: Built): WhistleLoaded {
  let busy: Promise<unknown> = Promise.resolve(); // one run() at a time per session
  return {
    executionProviders: { encoder: b.encEp, decoder: 'wasm' },
    encoderPrecision: b.encPrec,
    reset() { try { b.backend.release(); } catch { /* best effort */ } },
    async release() {
      for (const x of b.sessions) { try { await x.release?.(); } catch { /* best effort */ } }
      releaseOrtDevice(b.dev);
    },
    async transcribe(audio, sampleRate) {
      const run = busy.then(async (): Promise<{ text: string; metrics: Record<string, number>; processingTimeMs: number }> => {
        const t0 = performance.now();
        const pcm = resampleTo16k(audio, sampleRate);
        // Whistle emits words on non-speech: no 100 ms frame above RMS 0.006 means no decode (CPU row: cactus.js).
        if (!gateSpeech(pcm, RATE).speech) {
          return { text: '', metrics: { noSpeech: 1, steps: 0, decodeMs: 0, encodeMs: 0, encoderOnWebgpu: b.encEp === 'webgpu' ? 1 : 0 }, processingTimeMs: Math.round(performance.now() - t0) };
        }
        const texts: string[] = [];
        let steps = 0, decodeMs = 0, encodeMs = 0;
        for (const [s, e] of planWindows(pcm, RATE, GPU_PASS_SECONDS)) {
          const win = pcm.subarray(s, e);
          if (isSilent(win)) continue;
          const r = await transcribe(b.backend, b.ctx, win, { language: 'en' });
          if (r.text) texts.push(r.text);
          if (r.timing) { steps += r.timing.steps; decodeMs += r.timing.decode_ms; encodeMs += r.timing.encode_ms; }
        }
        return {
          text: texts.join(' ').trim(),
          metrics: { steps, decodeMs: Math.round(decodeMs), encodeMs: Math.round(encodeMs), encoderOnWebgpu: b.encEp === 'webgpu' ? 1 : 0 },
          processingTimeMs: Math.round(performance.now() - t0),
        };
      });
      busy = run.catch(() => undefined);
      return run;
    },
  };
}

/** Registered under 'whistle-js' in loaders/index.ts (the captain's file). */
export const whistleJs: WebGpuLoader = { name: 'whistle-js', runtime: true, load };
