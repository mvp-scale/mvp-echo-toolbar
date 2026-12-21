/**
 * Cache-aware FastConformer RNN-T, streamed natively in 560 ms steps (the lab's
 * worker, following sherpa-onnx's online NeMo transducer): the encoder keeps its
 * cache between steps, decoding is greedy (at most 10 symbols per frame, blank is
 * the last token), and the text only grows.
 *
 * Spec urls: encoderUrl (+ encoderDataUrl, its weights), decoderUrl, joinerUrl,
 * tokenizerUrl ("token id" per line). All sessions run on one WebGPU device made
 * here; a GPU row is never served from wasm. GPU memory use is not measured, so
 * every load failure is thrown with its phase for the caller to report and
 * recover from. No dictated text is logged.
 */
import { loadInPhases } from '../failure-kind';
import { acquireOrtDevice, assertSessionOnDevice, gpuSessionOptions, releaseOrtDevice, type OrtDevice } from '../ort-device';
import { limitsModeOf } from './limits-mode';
import { createFrameStream, CHUNK_FRAMES, MEL } from './nemotron/features';
import type { LoadResult, LoadSpec, LoadedModel, LoaderEnv, ModelStream, WebGpuLoader } from './types';

const REQUIRED = ['encoderUrl', 'encoderDataUrl', 'decoderUrl', 'joinerUrl', 'tokenizerUrl'] as const;
const RATE = 16000;
const MAX_SYMBOLS = 10;
/** Silence in front of a stream's first audio, so the first word has something before it. */
const LEAD_S = 0.08;
/** Silence fed after the last audio so the last words come out. */
const TAIL_S = 0.6;
/** Encoder cache shapes of the 560 ms export; a row's loaderOptions may override them. */
const CACHE_CHANNEL = [1, 24, 70, 1024];
const CACHE_TIME = [1, 24, 1024, 8];
/** Prediction-network state, used when the graph does not describe its inputs. */
const DECODER_STATE = [2, 1, 640];

type Assets = Record<(typeof REQUIRED)[number], Uint8Array>;

// Test seam only: lets a unit test hand the loader a stub ORT. Null in the app.
let ortOverride: any = null;
export function __setOrtForTest(ort: any): void { ortOverride = ort; }

async function fetchBytes(url: string, file: string, env: LoaderEnv): Promise<Uint8Array> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`fetch ${file}: HTTP ${res.status}`);
  const total = Number(res.headers.get('content-length')) || 0;
  if (!res.body) return new Uint8Array(await res.arrayBuffer());
  const reader = res.body.getReader();
  // With a known size the weights are held once, not as chunks and then a copy.
  let out = new Uint8Array(total || 1 << 20);
  let loaded = 0;
  let lastPct = -1;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (loaded + value.length > out.length) {
      const bigger = new Uint8Array(Math.max(out.length * 2, loaded + value.length));
      bigger.set(out.subarray(0, loaded));
      out = bigger;
    }
    out.set(value, loaded);
    loaded += value.length;
    const pct = total ? Math.round((loaded / total) * 100) : 0;
    if (pct !== lastPct) { lastPct = pct; env.onProgress({ file, loaded, total, pct }); }
  }
  return out.subarray(0, loaded);
}

/** `token id` per line; `▁` starts a word; `<...>` markers are not text. */
export function parseTokens(text: string): string[] {
  const tokens: string[] = [];
  for (const line of text.split('\n')) {
    const space = line.lastIndexOf(' ');
    if (space > 0) tokens[Number(line.slice(space + 1))] = line.slice(0, space);
  }
  return tokens;
}

export const detokenize = (ids: number[], tokens: string[]): string => ids
  .map((id) => tokens[id] ?? '')
  .filter((t) => !/^<[^>]*>$/.test(t))
  .join('')
  .replace(/▁/g, ' ')
  .replace(/\s+/g, ' ')
  .trim();

interface Sessions { encoder: any; decoder: any; joiner: any }

const argmax = (a: ArrayLike<number>): number => {
  let best = 0;
  for (let i = 1; i < a.length; i++) if (a[i] > a[best]) best = i;
  return best;
};
const dataOf = async (t: any): Promise<any> => (typeof t.getData === 'function' ? t.getData() : t.data);

/** Everything the greedy RNN-T loop of ONE stream carries: the prediction network's state and the tokens so far. */
function createGreedy(ort: any, s: Sessions, tokens: string[]) {
  const blank = tokens.length - 1;
  const meta = (name: string) => (s.decoder.inputMetadata as any[] | undefined)?.find((m) => m.name === name);
  const [targets, targetLength, ...stateNames] = s.decoder.inputNames;
  const stateOut = s.decoder.outputNames.slice(s.decoder.outputNames.length - stateNames.length);
  const zeros = (dims: number[]) => new ort.Tensor('float32', new Float32Array(dims.reduce((a, b) => a * b, 1)), dims);
  const int = (name: string, value: number, dims: number[]) => (meta(name)?.type === 'int64'
    ? new ort.Tensor('int64', BigInt64Array.from([BigInt(value)]), dims)
    : new ort.Tensor('int32', Int32Array.from([value]), dims));
  // The pinned decoder export has a FIXED batch of 1 on its second state (the LSTM cell: `onnx::Slice_3` [2,1,640]; ORT
  // refuses batch 2), so decoding is one call per stream.
  let states = stateNames.map((name: string) => {
    const shape = meta(name)?.shape as Array<number | string> | undefined;
    return zeros(shape ? shape.map((d) => (typeof d === 'number' && d > 0 ? d : 1)) : DECODER_STATE);
  });
  let decoded: any = null; // the prediction network's output for the last token
  const ids: number[] = [];

  async function predict(token: number) {
    const feeds: Record<string, unknown> = { [targets]: int(targets, token, [1, 1]), [targetLength]: int(targetLength, 1, [1]) };
    stateNames.forEach((name: string, i: number) => { feeds[name] = states[i]; });
    const out = await s.decoder.run(feeds);
    states = stateOut.map((name: string) => out[name]);
    decoded = out[s.decoder.outputNames[0]];
  }

  return {
    /** The joiner over `count` encoder frames; `at(f, d)` is the value of feature `d` at frame `f`. */
    async frames(count: number, dim: number, at: (f: number, d: number) => number) {
      if (!decoded) await predict(blank);
      const [encInput, decInput] = s.joiner.inputNames;
      for (let f = 0; f < count; f++) {
        const column = new Float32Array(dim);
        for (let d = 0; d < dim; d++) column[d] = at(f, d);
        const frame = new ort.Tensor('float32', column, [1, dim, 1]);
        for (let q = 0; q < MAX_SYMBOLS; q++) {
          const logits = await s.joiner.run({ [encInput]: frame, [decInput]: decoded });
          const id = argmax(await dataOf(logits[s.joiner.outputNames[0]]));
          if (id === blank) break;
          ids.push(id);
          await predict(id);
        }
      }
    },
    text: () => detokenize(ids, tokens),
  };
}

/** The encoder's inputs and cache-carrying outputs (names read from the graph) for ONE stream. */
function createEncoder(ort: any, s: Sessions, options: Record<string, any>) {
  const [signal, length, inChannel, inTime, inLen] = s.encoder.inputNames;
  const [encOut] = s.encoder.outputNames;
  const next = s.encoder.outputNames.filter((name: string) => /next/i.test(name));
  const zeros = (dims: number[]) => new ort.Tensor('float32', new Float32Array(dims.reduce((a, b) => a * b, 1)), dims);
  let channel = zeros(options.cacheChannel ?? CACHE_CHANNEL);
  let time = zeros(options.cacheTime ?? CACHE_TIME);
  let cacheLen = new ort.Tensor('int64', new BigInt64Array(1), [1]);
  return {
    /** One 560 ms step. */
    async step(features: Float32Array) {
      const out = await s.encoder.run({
        [signal]: new ort.Tensor('float32', features, [1, MEL, CHUNK_FRAMES]),
        [length]: new ort.Tensor('int64', BigInt64Array.from([BigInt(CHUNK_FRAMES)]), [1]),
        [inChannel]: channel, [inTime]: time, [inLen]: cacheLen,
      });
      [channel, time, cacheLen] = next.map((name: string) => out[name]);
      const enc = out[encOut];
      const [, dim, count] = enc.dims;
      return { dim: dim as number, count: count as number, values: await dataOf(enc) };
    },
  };
}

function openStream(ort: any, s: Sessions, tokens: string[], options: Record<string, any>): ModelStream {
  const frames = createFrameStream();
  frames.push(new Float32Array(Math.round(LEAD_S * RATE)));
  const encoder = createEncoder(ort, s, options);
  const greedy = createGreedy(ort, s, tokens);

  async function encode(features: Float32Array) {
    const { dim, count, values } = await encoder.step(features);
    await greedy.frames(count, dim, (f, d) => values[d * count + f]);
  }

  return {
    async feed(audio, o = { final: false }) {
      frames.push(audio);
      if (o.final) frames.push(new Float32Array(Math.round(TAIL_S * RATE)));
      for (let block = frames.take(o.final); block; block = frames.take(o.final)) await encode(block);
      return greedy.text();
    },
  };
}

function wrap(ort: any, s: Sessions, tokens: string[], options: Record<string, any>, dev: OrtDevice | null): LoadedModel {
  const open = () => openStream(ort, s, tokens, options);
  return {
    openStream: open,
    reset() { /* each stream and each one-shot call starts from fresh caches */ },
    async transcribe(audio) {
      const t0 = performance.now();
      const text = await open().feed(audio, { final: true });
      return { text, processingTimeMs: Math.round(performance.now() - t0) };
    },
    async release() {
      for (const x of [s.encoder, s.decoder, s.joiner]) { try { await x.release?.(); } catch { /* best effort */ } }
      releaseOrtDevice(dev);
    },
  };
}

async function load(spec: LoadSpec, env: LoaderEnv): Promise<LoadResult> {
  const missing = REQUIRED.filter((k) => !spec.urls?.[k]);
  if (missing.length) return { ok: false, code: 'not-installed', error: `model files missing for: ${missing.join(', ')}` };
  if (!env.backend.startsWith('webgpu')) {
    return { ok: false, code: 'model-unavailable', error: 'unavailable: this model runs on WebGPU only and no WebGPU backend is active' };
  }
  let adopted: LoadedModel | null = null;
  let dev: OrtDevice | null = null;
  try {
    const model = await loadInPhases<Assets, LoadedModel>({
      deviceLost: () => env.loss.wasLost(),
      fetch: async () => {
        const a = {} as Assets;
        for (const k of REQUIRED) a[k] = await fetchBytes(spec.urls[k], k, env);
        return a;
      },
      createSession: async (assets) => {
        const a = assets as Assets;
        // The graph names its weight file; main's spec carries that name.
        const dataName = (spec.filenames as Record<string, string> | undefined)?.encoderDataUrl;
        if (!dataName) throw new Error('the load spec has no file name for encoderDataUrl');
        await env.watchGpuDevice(); // armed first: a loss here must not read as capability
        const mod: any = ortOverride ?? await import('onnxruntime-web');
        const ort = mod.default ?? mod;
        dev = await acquireOrtDevice({ limitsMode: limitsModeOf(spec) });
        const options = { ...gpuSessionOptions(dev), graphOptimizationLevel: 'all' as const };
        const create = (bytes: Uint8Array, more: object = {}) => ort.InferenceSession.create(bytes, { ...options, ...more });
        const sessions: Sessions = {
          encoder: await create(a.encoderUrl, { externalData: [{ path: dataName, data: a.encoderDataUrl }] }),
          decoder: await create(a.decoderUrl),
          joiner: await create(a.joinerUrl),
        };
        const tokens = parseTokens(new TextDecoder().decode(a.tokenizerUrl));
        return wrap(ort, sessions, tokens, spec.loaderOptions ?? {}, dev);
      },
      warmup: async (m) => {
        adopted = m;
        env.adopt(m);
        await m.transcribe(new Float32Array(RATE), RATE); // 1 s of silence compiles the shaders
        assertSessionOnDevice(dev as unknown as OrtDevice, 'the streaming model');
      },
    });
    return { ok: true, model: adopted ?? model };
  } catch (error) {
    releaseOrtDevice(dev); // whatever fitted on the GPU is given back before the failure is reported
    throw error;
  }
}

export const nemotronStream: WebGpuLoader = {
  name: 'nemotron-stream',
  runtime: true,
  loadProof: { kind: 'canary', why: 'the streaming model is loaded once: default limits were never measured for it' },
  load,
};
