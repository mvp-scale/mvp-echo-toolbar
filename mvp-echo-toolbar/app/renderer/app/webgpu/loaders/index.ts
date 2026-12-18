/**
 * name -> loader. The names equal the registry's `LOADERS` keys for engine
 * 'webgpu' (a test checks it), and a name that is not here is a structured
 * failure, never a throw.
 */
import type { LoadResult, LoadSpec, LoaderEnv, WebGpuLoader } from './types';
export type { LoadResult, LoadSpec, LoadedModel, LoaderEnv, WebGpuLoader } from './types';
import { parakeetJs } from './parakeet-js';
import { earshot } from './earshot';
import { whistleJs } from './whistle-js';
import { fluidMini } from './fluid-mini';
import { cohere } from './cohere';
import { nemotronStream } from './nemotron-stream';
import { gateSpeech } from '../speech-gate';

/**
 * The one speech gate of the capture window, so recorded and live pass through it alike: a spec with `speechGate`
 * (from the registry row) never decodes audio without speech.
 */
function gated(loader: WebGpuLoader): WebGpuLoader {
  return {
    name: loader.name,
    runtime: loader.runtime,
    loadProof: loader.loadProof,
    async load(spec, env) {
      const r = await loader.load(spec, env);
      if (r.ok && spec.speechGate) {
        const model = r.model; // patched in place: the worker may already hold it (env.adopt)
        const run = model.transcribe.bind(model);
        model.transcribe = async (audio, sampleRate, options) => (gateSpeech(audio, sampleRate).speech
          ? run(audio, sampleRate, options)
          : { text: '', metrics: { noSpeech: 1 }, processingTimeMs: 0 });
        delete model.transcribeBatch; // a gated model goes window by window, through the gate above
      }
      return r;
    },
  };
}

export const WEBGPU_LOADERS: Readonly<Record<string, WebGpuLoader>> = {
  'parakeet-js': gated(parakeetJs),
  earshot: gated(earshot),
  'whistle-js': gated(whistleJs),
  'fluid-mini': gated(fluidMini),
  cohere: gated(cohere),
  'nemotron-stream': gated(nemotronStream),
};

export function getLoader(name: unknown): WebGpuLoader | null {
  return typeof name === 'string' && Object.prototype.hasOwnProperty.call(WEBGPU_LOADERS, name)
    ? WEBGPU_LOADERS[name]
    : null;
}

/** Look the loader up and run it. Unknown name: `{ok:false}`, nothing runs. */
export async function loadWithSpec(spec: LoadSpec, env: LoaderEnv): Promise<LoadResult> {
  const loader = getLoader(spec?.loader);
  if (!loader) {
    return {
      ok: false,
      code: 'loader-unavailable',
      error: `unavailable: this version has no runtime for loader "${String(spec?.loader)}"`,
    };
  }
  return loader.load(spec, env);
}

/**
 * The spec an `init` message carries. `spec` is the normal form. A bare `urls`
 * map (older callers, with `filenames` inside it) is a parakeet-js spec, and no
 * files at all is the `--no-model-store` debug path: CaptureApp sends that only
 * when asked to, never as a fallback from a failed store.
 */
export function specFromMessage(msg: { spec?: unknown; urls?: Record<string, any> }): LoadSpec {
  const spec = msg.spec as LoadSpec | undefined;
  if (spec && typeof spec === 'object' && typeof spec.loader === 'string') return spec;
  const raw = (spec as Record<string, any> | undefined) ?? msg.urls;
  if (raw && typeof raw === 'object') {
    const { filenames, ...urls } = raw;
    return { modelId: '', loader: 'parakeet-js', urls, ...(filenames ? { filenames } : {}), loaderOptions: {} };
  }
  return { modelId: '', loader: 'parakeet-js', urls: {}, loaderOptions: {}, debugHub: true };
}
