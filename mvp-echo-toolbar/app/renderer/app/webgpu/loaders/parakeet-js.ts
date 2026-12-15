/**
 * The parakeet.js loader: today's load path, moved out of inference-worker.ts.
 *
 * Everything model specific lives here (fromUrls, the fp16 session proof, the
 * chunked long-audio transcribe). Nothing here names a model or a file: the urls
 * and upstream names arrive in the spec, built by main from the registry row.
 */
import { getParakeetModel, ParakeetModel as ParakeetModelClass } from 'parakeet.js';
import { loadInPhases } from '../failure-kind';
import { proveSessionInputs } from '../session-proof';
import { chunkPlanFor, dedupeOverlappingWords, joinWords } from '../chunk-plan';
import { encoderQuantFor } from './quant';
import type { LoadResult, LoadSpec, LoadedModel, LoaderEnv, WebGpuLoader } from './types';

/**
 * `--no-model-store` only. A parakeet.js hub id for the debug path; a normal
 * launch never reaches it, and a failed model store never falls back to it.
 */
const DEBUG_HUB_ID = 'parakeet-tdt-0.6b-v2';

type RawModel = {
  transcribe(audio: Float32Array, rate: number, opts: Record<string, unknown>): Promise<any>;
  transcribeLongAudio(audio: Float32Array, rate: number, opts: Record<string, unknown>): Promise<any>;
  resetMelCache?(): void;
  clearIncrementalCache?(): void;
};

/** Wrap a parakeet.js model in the worker's model interface. */
export function wrapParakeet(raw: RawModel): LoadedModel {
  return {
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
      const metrics = (result as any).metrics || {};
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

async function load(spec: LoadSpec, env: LoaderEnv): Promise<LoadResult> {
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
      if (backend.startsWith('webgpu')) await env.watchGpuDevice();
      if (hasFiles) {
        console.log('[ParakeetWorker] Loading from local store');
        return ParakeetModelClass.fromUrls({
          ...spec.urls,
          ...(spec.filenames ? { filenames: spec.filenames } : {}),
          backend,
          // The preprocessor stays JS, so no preprocessorUrl is needed.
          preprocessorBackend: 'js',
        } as any) as unknown as RawModel;
      }
      return ParakeetModelClass.fromUrls({
        ...assets.urls,
        filenames: assets.filenames,
        preprocessorBackend: assets.preprocessorBackend,
        ...hubOptions,
      } as any) as unknown as RawModel;
    },
    warmup: async (loaded) => {
      adopted = wrapParakeet(loaded);
      env.adopt(adopted);
      // First WebGPU inference compiles shaders (1-5s).
      console.log('[ParakeetWorker] Running warmup...');
      await (loaded as any).transcribe(new Float32Array(16000), 16000); // 1s silence
    },
  });
  return { ok: true, model: adopted ?? wrapParakeet(model) };
}

export const parakeetJs: WebGpuLoader = { name: 'parakeet-js', runtime: true, load };
