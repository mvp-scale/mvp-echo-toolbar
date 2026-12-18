/**
 * The contract between the worker and a WebGPU loader.
 *
 * Main builds a LoadSpec from the registry row (webgpuAdapter.buildLoadSpec) and
 * the renderer hands it to the worker unchanged. A loader never throws for "this
 * build cannot run that": it resolves `{ok:false, code, error}`. A load that
 * fails part-way throws a LoadError so the phase classification still applies.
 */
import type { createDeviceLossWatch } from '../failure-kind';

export interface LoadSpec {
  modelId: string;
  loader: string;
  /** The registry variant the files belong to (e.g. the encoder quantisation). */
  variant?: string;
  /** `<key>: url` for every file, e.g. encoderUrl, decoderUrl, tokenizerUrl. */
  urls: Record<string, string>;
  /** Upstream graph names; parakeet.js derives `<encoder>.data` from them. */
  filenames?: { encoder: string; decoder: string };
  loaderOptions?: Record<string, unknown>;
  /** The registry row's flag: audio without speech is not decoded (loaders/index.ts). */
  speechGate?: boolean;
  /**
   * Debug only (`--no-model-store`): there are no urls, fetch from the hub. Nothing
   * sets this on a normal path, and a failed model store never turns it on.
   */
  debugHub?: boolean;
}

export type UnavailableCode = 'loader-unavailable' | 'model-unavailable' | 'not-installed' | 'damaged';

/** A native stream: feed new 16 kHz audio, get everything the model has said since the stream opened. */
export interface ModelStream {
  feed(audio: Float32Array, o?: { final: boolean }): Promise<string>;
}

/** What a loaded model looks like to the worker. */
export interface LoadedModel {
  transcribe(
    audio: Float32Array,
    sampleRate: number,
    options?: { words?: boolean },
  ): Promise<{
    text: string;
    words?: Array<Record<string, unknown>>;
    confidence?: number;
    metrics?: Record<string, number>;
    processingTimeMs?: number;
  }>;
  /** Several windows in one call (recorded mode, rows with `recorded.batch`). Same answers, same order. */
  transcribeBatch?(
    audios: Float32Array[],
    sampleRate: number,
    options?: { words?: boolean },
  ): Promise<Array<Awaited<ReturnType<LoadedModel['transcribe']>>>>;
  /** The execution providers the sessions really use, read after the load (not the ones asked for). */
  eps?: { encoder: 'webgpu' | 'wasm'; decoder: 'wasm' };
  /** Only models that stream natively. */
  openStream?(): ModelStream;
  /** Drop per-utterance scratch state. Best effort. */
  reset?(): void;
  /** Free the sessions and the GPU device this model holds (one GPU engine at a time). Loaders that create a device implement it. */
  release?(): Promise<void>;
}

/** What the worker lends a loader. */
export interface LoaderEnv {
  backend: 'webgpu-hybrid' | 'wasm';
  /** The encoder variant the caller probed (decides the fp16 proof). */
  encoderQuant: 'fp32' | 'fp16';
  loss: ReturnType<typeof createDeviceLossWatch>;
  /** Start watching a GPU device for loss, before session creation. */
  watchGpuDevice(): Promise<void>;
  deviceAlive(): Promise<boolean>;
  /** Called in the warmup phase, so a loss during warmup can clear the worker's model. */
  adopt(model: LoadedModel): void;
  onProgress(p: { file: string; loaded: number; total: number; pct: number }): void;
}

export type LoadResult =
  | { ok: true; model: LoadedModel }
  | { ok: false; code: UnavailableCode; error: string };

/** How the load proof (load-proof.ts) treats a loader's GPU load. A loader that declares none has no proof. */
export type LoadProofPlan =
  /** Also loads with default device limits (and, with `wasmReference`, on WASM) and compares the texts. */
  | { kind: 'differential'; wasmReference?: boolean }
  /** One production load only: canary and silence. `why` there is no comparison is recorded. */
  | { kind: 'canary'; why: string };

export interface WebGpuLoader {
  readonly name: string;
  readonly loadProof?: LoadProofPlan;
  /** False for a stub: nothing in this build can run it. */
  readonly runtime: boolean;
  load(spec: LoadSpec, env: LoaderEnv): Promise<LoadResult>;
}
