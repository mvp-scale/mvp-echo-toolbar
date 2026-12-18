/**
 * The parakeet.js loader: today's load path, moved out of inference-worker.ts.
 *
 * Everything model specific lives here (fromUrls, the fp16 session proof, the
 * chunked long-audio transcribe). Nothing here names a model or a file: the urls
 * and upstream names arrive in the spec, built by main from the registry row.
 */
import { getParakeetModel, ParakeetModel as ParakeetModelClass } from 'parakeet.js';
import { LoadError, loadInPhases } from '../failure-kind';
import { assertOrtWasmPathsLocal } from '../ort-wasm';
import { proveSessionInputs } from '../session-proof';
import { chunkPlanFor, dedupeOverlappingWords, joinWords } from '../chunk-plan';
import { encoderQuantFor } from './quant';
import type { LoadResult, LoadSpec, LoadedModel, LoaderEnv, WebGpuLoader } from './types';
import { acquireOrtDevice, releaseOrtDevice, type OrtDevice } from '../ort-device';
import { limitsModeOf } from './limits-mode';

/**
 * `--no-model-store` only. A parakeet.js hub id for the debug path; a normal
 * launch never reaches it, and a failed model store never falls back to it.
 */
const DEBUG_HUB_ID = 'parakeet-tdt-0.6b-v2';

type LoadedEps = { encoder: 'webgpu' | 'wasm'; decoder: 'wasm' };

type RawModel = {
  transcribe(audio: Float32Array, rate: number, opts: Record<string, unknown>): Promise<any>;
  transcribeLongAudio(audio: Float32Array, rate: number, opts: Record<string, unknown>): Promise<any>;
  resetMelCache?(): void;
  clearIncrementalCache?(): void;
};

/** Wrap a parakeet.js model in the worker's model interface. */
export function wrapParakeet(raw: RawModel, eps?: LoadedEps): LoadedModel {
  return {
    ...(eps ? { eps } : {}),
    reset() {
      // Drop any per-utterance scratch cache before each one-shot transcription,
      // cheap insurance against warm-worker state producing an empty result.
      try {
        raw.resetMelCache?.();
        raw.clearIncrementalCache?.();
      } catch { /* ok */ }
    },

    async transcribe(audio, sampleRate, options = {}) {
      const wantWords = options.words === true;
      // Time it ourselves: enableProfiling is off, which also drops the
      // library's internal metrics.
      const t0 = performance.now();

      // Long audio MUST be chunked. A single one-shot transcribe() collapses to an
      // empty result somewhere above ~60-90s, so every long dictation silently
      // failed. The library only auto-chunks above 180s, so the window length is
      // passed explicitly.
      const plan = chunkPlanFor(audio.length, sampleRate);
      let result: any;
      let text: string;
      let words: Array<Record<string, unknown>> | undefined;
      if (plan.chunked) {
        // returnTimestamps gives us the word list, which we need because the
        // library's merge duplicates its 10s window overlap verbatim at every seam.
        result = await raw.transcribeLongAudio(audio, sampleRate, {
          chunkLengthS: plan.chunkLengthS,
          returnTimestamps: true,
          returnConfidences: true,
          enableProfiling: false,
        });
        const rawWords = Array.isArray(result.words) ? result.words : [];
        const deduped = dedupeOverlappingWords(rawWords);
        if (deduped.length !== rawWords.length) {
          console.log(`[ParakeetWorker] seam dedup: removed ${rawWords.length - deduped.length} duplicated word(s)`);
        }
        // A missing word list degrades to the library's own text, not to silence.
        text = deduped.length > 0 ? joinWords(deduped) : (result.text || '');
        if (wantWords) words = deduped as any;
      } else {
        // Short audio stays on the single-shot path. The default call is
        // byte-identical to before: no timestamps unless the caller asked.
        result = await raw.transcribe(audio, sampleRate, {
          returnTimestamps: wantWords,
          returnConfidences: true,
          enableProfiling: false,
        });
        text = result.utterance_text || '';
        if (wantWords && Array.isArray(result.words)) words = result.words;
      }
      const metrics = { ...((result as any).metrics || {}), ...(eps ? { encoderOnWebGpu: eps.encoder === 'webgpu' ? 1 : 0 } : {}) };
      const scores = (result as any).confidence_scores;
      return {
        text,
        ...(words ? { words } : {}),
        confidence: scores?.word_avg ?? scores?.token_avg ?? undefined,
        metrics,
        processingTimeMs: metrics.total_ms ?? Math.round(performance.now() - t0),
      };
    },
  };
}

/** The pieces a load needs from outside; tests lend stubs, the app uses the real ones. */
export interface ParakeetDeps {
  ParakeetModelClass: { fromUrls(opts: any): Promise<any> };
  getParakeetModel: (id: string, opts: any) => Promise<any>;
  /** The ORT instance parakeet.js configured (it sets globalThis.ort). */
  getOrt: () => any;
  hasWebGpu: () => boolean;
  /** Adapter gate (no adapter / software adapter refuse). Set in REAL_DEPS; a stub may leave it out. */
  preflightGpu?: (limitsMode: 'adapter-max' | 'default') => Promise<OrtDevice>;
}

const REAL_DEPS: ParakeetDeps = {
  ParakeetModelClass: ParakeetModelClass as any,
  getParakeetModel: getParakeetModel as any,
  getOrt: () => (globalThis as any).ort,
  hasWebGpu: () => typeof navigator !== 'undefined' && !!(navigator as any).gpu,
  preflightGpu: (limitsMode) => acquireOrtDevice({ limitsMode }),
};

/**
 * parakeet.js turns a WebGPU request into WASM, with a console warning, when
 * the browser has no WebGPU. A GPU row must not be served from WASM: after the
 * sessions exist, ORT's WebGPU device has to exist too, or the load fails.
 * The WASM backend is only ever an explicit choice (env.backend === 'wasm').
 */
export function encoderProviders(backend: string, ort: any): LoadedEps {
  if (!backend.startsWith('webgpu')) return { encoder: 'wasm', decoder: 'wasm' };
  let device: unknown;
  try { device = ort?.env?.webgpu?.device; } catch { device = undefined; }
  if (!device) {
    throw new LoadError(
      'WebGPU was requested but the encoder session is running on WASM (no WebGPU device was created); refusing to serve a GPU row from the CPU',
      'session-create',
    );
  }
  return { encoder: 'webgpu', decoder: 'wasm' };
}

async function load(spec: LoadSpec, env: LoaderEnv): Promise<LoadResult> {
  return loadParakeet(spec, env, REAL_DEPS);
}

/*
 * Wave 4 GPU gate, v2 via parakeet.js 1.4.4: its fromUrls() hard-codes the encoder EP as
 * { name: 'webgpu', deviceType: 'gpu', powerPreference: 'high-performance' } and offers no `device` option, so the
 * shared helper (../ort-device) cannot hand it a device. What holds instead:
 *  - the worker's watchGpuDevice() has already refused a missing or software adapter (before any session);
 *  - ORT-Web 1.30.0 requests the ADAPTER'S OWN maximum maxStorageBufferBindingSize / maxBufferSize when it makes its
 *    own device (measured on the SwiftShader rig, probes/ort-ab, DEVMODE=none: ortRequestDesc), so there is no
 *    default-limits device here to widen;
 *  - the hybrid EP list parakeet.js builds ends in 'wasm': a silent fallback is caught by encoderProviders() below.
 */
export async function loadParakeet(spec: LoadSpec, env: LoaderEnv, deps: ParakeetDeps): Promise<LoadResult> {
  const { ParakeetModelClass, getParakeetModel } = deps;
  const { backend, loss } = env;
  // What the spec carries wins over what was probed (an fp32-only row on an fp16 GPU).
  const encoderQuant = encoderQuantFor(spec, env.encoderQuant);
  const hasFiles = !!spec.urls && !!spec.urls.encoderUrl && !!spec.urls.decoderUrl && !!spec.urls.tokenizerUrl;
  if (!hasFiles && !spec.debugHub) {
    return { ok: false, code: 'not-installed', error: 'model files missing for: encoder, decoder or tokenizer' };
  }
  console.log(`[ParakeetWorker] Loading ${spec.modelId || 'model'} (${backend}, encoder=${encoderQuant}, source=${hasFiles ? 'store' : 'debug hub'})...`);

  // The progress callback fires once per network read chunk. Throttle to
  // whole-percent transitions so it doesn't flood the log.
  let lastPct = -1;
  let lastFile = '';
  const hubOptions = {
    backend,
    // Ask for the encoder this machine can actually run (see CaptureApp's probe).
    encoderQuant,
    // The decoder always runs on WASM in webgpu mode; int8 is its low-memory quant.
    decoderQuant: 'int8' as const,
    verbose: false,
    progress: (p: { loaded: number; total: number; file: string }) => {
      const pct = p.total > 0 ? Math.round((p.loaded / p.total) * 100) : 0;
      if (pct === lastPct && p.file === lastFile) return;
      lastPct = pct;
      lastFile = p.file;
      env.onProgress({ file: p.file, loaded: p.loaded, total: p.total, pct });
    },
  };

  // `model` is adopted in warmup only: assigning the result afterwards would
  // bring back a model the loss watch had just cleared.
  let adopted: LoadedModel | null = null;
  let eps: LoadedEps | undefined;
  const model = await loadInPhases<any, RawModel>({
    deviceLost: () => loss.wasLost(),
    // Only fp16 has somewhere to fall back to, and the proof re-reads the model.
    sessionInputsProven: encoderQuant === 'fp16' && backend.startsWith('webgpu')
      ? (assets) => proveSessionInputs({
        urls: hasFiles ? spec.urls : assets?.urls ?? {},
        ort: (globalThis as any).ort, // set by parakeet.js once it has imported it
        deviceAlive: env.deviceAlive,
      })
      : undefined,
    fetch: hasFiles ? undefined : () => getParakeetModel(DEBUG_HUB_ID, hubOptions),
    createSession: async (assets) => {
      // Armed first: a loss during session creation must not read as capability.
      if (backend.startsWith('webgpu')) {
        if (!deps.hasWebGpu()) {
          throw new LoadError('WebGPU was requested but this browser has no WebGPU; refusing to serve a GPU row from WASM', 'session-create');
        }
        await env.watchGpuDevice();
        // parakeet.js 1.4.4 builds its own sessions with `{name:'webgpu'}` and has no option to take a device, so the
        // shared helper cannot hand it one. What is done instead: refuse no/software adapters exactly like the other
        // loaders, ask ORT for the high-performance adapter (documented ort.env.webgpu.powerPreference), and read back the
        // limits the device ORT really got. The A2 differential canary is what catches a too-small limit at run time.
        if (deps.preflightGpu) {
          try { releaseOrtDevice(await deps.preflightGpu(limitsModeOf(spec))); } catch (e: any) { throw new LoadError(String(e?.message ?? e), 'session-create'); }
        }
        try { const o = deps.getOrt(); if (o?.env?.webgpu) o.env.webgpu.powerPreference = 'high-performance'; } catch { /* env not ready yet */ }
      }
      const made = hasFiles
        ? await (async () => {
          console.log('[ParakeetWorker] Loading from local store');
          return ParakeetModelClass.fromUrls({
            ...spec.urls,
            ...(spec.filenames ? { filenames: spec.filenames } : {}),
            backend,
            // The preprocessor stays JS, so no preprocessorUrl is needed.
            preprocessorBackend: 'js',
          } as any);
        })()
        : await ParakeetModelClass.fromUrls({
          ...assets.urls,
          filenames: assets.filenames,
          preprocessorBackend: assets.preprocessorBackend,
          ...hubOptions,
        } as any);
      // parakeet.js may have filled in a CDN folder or fallen back to WASM: both fail the load.
      assertOrtWasmPathsLocal(deps.getOrt());
      eps = encoderProviders(backend, deps.getOrt());
      if (backend.startsWith('webgpu')) {
        try { const l = deps.getOrt()?.env?.webgpu?.device?.limits; console.log(`[ParakeetWorker] ORT device limits: maxStorageBufferBindingSize=${l?.maxStorageBufferBindingSize} maxBufferSize=${l?.maxBufferSize}`); } catch { /* informational */ }
      }
      console.log(`[ParakeetWorker] encoder EP=${eps.encoder} decoder EP=${eps.decoder}`);
      return made as unknown as RawModel;
    },
    warmup: async (loaded) => {
      adopted = wrapParakeet(loaded, eps);
      env.adopt(adopted);
      // First WebGPU inference compiles shaders (1-5s).
      console.log('[ParakeetWorker] Running warmup...');
      await (loaded as any).transcribe(new Float32Array(16000), 16000); // 1s silence
    },
  });
  return { ok: true, model: adopted ?? wrapParakeet(model, eps) };
}

export const parakeetJs: WebGpuLoader = { name: 'parakeet-js', runtime: true, load };
