/**
 * Fluid Speech Mini on ORT-Web. The pipeline itself (mel, chunked frontend, encoder, TDT
 * decode) is the shared port in `app/stt/adapters/loaders/fluid-mini-ort.mjs`, the same
 * code the CPU path runs; this file only fetches the files and builds the four sessions.
 *
 * Spec urls: frontendUrl, encoderUrl, encoderDataUrl, decoderUrl, jointUrl, tokenizerUrl,
 * configUrl, melFiltersUrl (mosiah copy, rev 4c63803, CC-BY-4.0).
 * Encoder + frontend on `webgpu`; decoder and joint on wasm. Any other backend is refused
 * (`model-unavailable`), never run on wasm under the GPU row's name, as in the reference. Sessions are created one at a time (ORT-Web 1.30
 * stalls on concurrent creation across EPs). One pass is capped at 30 s on the GPU
 * (ORT #33755 silent-zero). No dictated text is logged.
 */
import { loadInPhases } from '../failure-kind';
import {
  FluidMiniModel, Tokenizer, parseNpy,
  type FluidMiniConfig,
} from '../../../../stt/adapters/loaders/fluid-mini-ort.mjs';
import { acquireOrtDevice, assertSessionOnDevice, gpuSessionOptions, releaseOrtDevice, type OrtDevice } from '../ort-device';
import { limitsModeOf } from './limits-mode';
import type { LoadResult, LoadSpec, LoadedModel, LoaderEnv, WebGpuLoader } from './types';

const REQUIRED = ['frontendUrl', 'encoderUrl', 'encoderDataUrl', 'decoderUrl', 'jointUrl', 'tokenizerUrl', 'configUrl', 'melFiltersUrl'] as const;
const GPU_PASS_SECONDS = 30;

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

/** The EP each session was created with; `webgpu` is only reported after a WebGPU device was seen. */
export interface FluidMiniEps { frontend: string; encoder: string; decoder: string; joint: string }
export type FluidMiniLoaded = LoadedModel & { executionProviders: FluidMiniEps };

// Test seam only: lets a unit test hand the loader a stub ORT. Null in the app.
let ortOverride: any = null;
export function __setOrtForTest(ort: any): void { ortOverride = ort; }

async function load(spec: LoadSpec, env: LoaderEnv): Promise<LoadResult> {
  const missing = REQUIRED.filter((k) => !spec.urls?.[k]);
  if (missing.length) return { ok: false, code: 'not-installed', error: `model files missing for: ${missing.join(', ')}` };
  // This loader only backs WebGPU rows (the CPU row has its own runner). A GPU row must never be
  // served from WASM under a GPU label: refuse, structured, before anything is fetched.
  if (!env.backend.startsWith('webgpu')) {
    return { ok: false, code: 'model-unavailable', error: 'unavailable: this model runs on WebGPU only and no WebGPU backend is active' };
  }
  const gpu = true;
  let adopted: FluidMiniLoaded | null = null;
  let eps: FluidMiniEps | null = null;
  let devHolder: OrtDevice | null = null;

  const model = await loadInPhases<Assets, FluidMiniModel>({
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
      // Reference transcribe.py: frontend + encoder on the chosen provider with enable_cpu_mem_arena=False and
      // enable_mem_pattern=False; decoder and joint ALWAYS on the CPU provider, one intra-op thread each.
      // ort.env.wasm.numThreads is global to the wasm runtime, so the 1 thread is set per session with intraOpNumThreads
      // (the ORT-Web equivalent of intra_op_num_threads=1); the GPU sessions carry the arena/pattern flags.
      const dev: OrtDevice = await acquireOrtDevice({ limitsMode: limitsModeOf(spec) });
      const heavy = { ...gpuSessionOptions(dev), graphOptimizationLevel: 'all', enableCpuMemArena: false, enableMemPattern: false };
      const cpu = { executionProviders: ['wasm'], graphOptimizationLevel: 'all', intraOpNumThreads: 1, enableCpuMemArena: false, enableMemPattern: false };
      const create = (bytes: Uint8Array, o: object) => ort.InferenceSession.create(bytes, o);
      // The graph names its weight file; the registry row's file name for that key (the spec carries it) is that name.
      const dataName = (spec.filenames as Record<string, string> | undefined)?.encoderDataUrl;
      if (!dataName) throw new Error('the load spec has no file name for encoderDataUrl');
      const encoder = await create(a.encoderUrl, { ...heavy, externalData: [{ path: dataName, data: a.encoderDataUrl }] });
      const frontend = await create(a.frontendUrl, heavy);
      const decoder = await create(a.decoderUrl, cpu);
      const joint = await create(a.jointUrl, cpu);
      // ORT-Web 1.30.0 sets no `ort.env.webgpu.device` when handed one: the proof that the encoder is on the GPU is the warmup below.
      devHolder = dev;
      eps = { frontend: 'webgpu', encoder: 'webgpu', decoder: 'wasm', joint: 'wasm' };
      const cfg: FluidMiniConfig = JSON.parse(new TextDecoder().decode(a.configUrl));
      if (gpu) { cfg.max_single_pass_seconds = GPU_PASS_SECONDS; cfg.split_target_seconds = 22; cfg.split_search_seconds = 6; }
      return new FluidMiniModel({
        ort, cfg,
        filters: parseNpy(a.melFiltersUrl).data,
        tokenizer: new Tokenizer(JSON.parse(new TextDecoder().decode(a.tokenizerUrl)), cfg),
        sessions: { frontend, encoder, decoder, joint },
      });
    },
    warmup: async (m) => {
      adopted = wrap(m, eps!, devHolder);
      env.adopt(adopted);
      await m.transcribe(new Float32Array(16000), 16000); // 1 s of silence compiles the shaders
      if (devHolder) assertSessionOnDevice(devHolder, 'the frontend and encoder');
    },
  });
  return { ok: true, model: adopted ?? wrap(model, eps!, devHolder) };
}

function wrap(m: FluidMiniModel, executionProviders: FluidMiniEps, dev: OrtDevice | null = null): FluidMiniLoaded {
  return {
    async release() {
      for (const x of Object.values((m as any).sessions ?? {})) { try { await (x as any).release?.(); } catch { /* best effort */ } }
      releaseOrtDevice(dev);
    },
    executionProviders,
    reset() { /* no per-utterance state is kept between calls */ },
    async transcribe(audio, sampleRate) {
      const t0 = performance.now();
      const r = await m.transcribe(audio, sampleRate);
      return { text: r.text, metrics: { ...r.metrics, encoderOnWebgpu: executionProviders.encoder === 'webgpu' ? 1 : 0 }, processingTimeMs: Math.round(performance.now() - t0) };
    },
  };
}

/** Not in the loader table yet: the registry row and `index.ts` entry are the captain's. */
export const fluidMini: WebGpuLoader = { name: 'fluid-mini', runtime: true, loadProof: { kind: 'differential' }, load };
