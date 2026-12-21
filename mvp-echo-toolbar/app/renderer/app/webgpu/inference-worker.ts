/**
 * Inference Worker — Runs parakeet.js in a Web Worker for non-blocking
 * speech-to-text inference via WebGPU or WASM.
 *
 * Messages IN:
 *   { type: 'init', backend?, encoderQuant?, spec: LoadSpec }
 *       spec = { modelId, loader, urls, filenames, loaderOptions } from main's
 *       registry row; the loader named in it does the loading (loaders/index.ts).
 *       A legacy `urls` map is read as a parakeet-js spec.
 *   { type: 'transcribe', audio: Float32Array, sampleRate: number, words?: boolean }
 *   { type: 'transcribe-batch', audios: Float32Array[], sampleRate: number, words?: boolean }
 *   { type: 'stream', audio: Float32Array, start: boolean, end: boolean }   native streaming models: new audio only
 *   { type: 'dispose' }
 *
 * Messages OUT:
 *   { type: 'ready', modelId }
 *   { type: 'transcription-result', text, words?, processingTime, confidence, metrics }
 *   { type: 'stream-result', text }   everything said since `start`
 *   { type: 'error', message, phase?, code? }   code = why a loader refused
 */

import './worker-console';
import { LoadError, createDeviceLossWatch, errorForLog } from './failure-kind';
import { getLoader, loadWithSpec, specFromMessage } from './loaders';
import type { LoadSpec, LoadedModel, LoaderEnv } from './loaders';
import type { ModelStream } from './loaders/types';
import { requireLocalOrtWasmPaths } from './ort-wasm';
import { loadCanaryClip, type CanaryClip } from './canary-clip';
import { ProofFailedError, finishProof, proofFor, runPreProbes, skipLoadProof, skippedProof, type PreRun, type Proof } from './load-proof';
import { DifferentialCanaryError } from './differential-canary';
import { acquireOrtDevice, setAllowSoftwareGpu, type OrtDevice } from './ort-device';

let model: LoadedModel | null = null;
let openStream: ModelStream | null = null;
// Held reference to the device we watch for loss — keeps it from being GC'd
// (a GC'd device resolves `.lost` with reason 'destroyed', which we ignore).
let lossWatchDevice: any = null;
let lossWatch = createDeviceLossWatch();
// What the gate saw (adapter, features, limits), sent with `ready` so main can record it.
let gateGpu: OrtDevice | null = null;

self.onmessage = async (event: MessageEvent) => {
  const msg = event.data;
  try {
    switch (msg.type) {
      case 'init':
        setAllowSoftwareGpu(msg.allowSoftwareGpu === true);
        await init(msg.backend || 'wasm', msg.encoderQuant || 'fp32', specFromMessage(msg), msg.canary);
        break;
      case 'transcribe':
        await transcribe(msg.audio, msg.sampleRate, msg.words === true);
        break;
      case 'transcribe-batch':
        await transcribeBatch(msg.audios, msg.sampleRate, msg.words === true);
        break;
      case 'stream':
        await stream(msg.audio, msg.start === true, msg.end === true);
        break;
      case 'dispose':
        dispose();
        break;
    }
  } catch (err) {
    const lostDevice = (msg.type === 'transcribe' || msg.type === 'transcribe-batch' || msg.type === 'stream') && await lossWatch.wasLost();
    self.postMessage({
      type: 'error',
      message: err instanceof Error ? err.message : String(err),
      ...(err instanceof LoadError ? { phase: err.phase, bytesVerified: err.bytesVerified } : {}),
      ...(lostDevice ? { phase: 'device' } : {}),
      ...(err instanceof ProofFailedError || err instanceof DifferentialCanaryError ? { proofFailed: true } : {}),
    });
  }
};

/**
 * Point ONNX Runtime at the wasm files shipped in this build, BEFORE any session
 * exists. parakeet.js only fills in a CDN url when nothing is set. The alias in
 * vite.config.ts makes this import and parakeet.js's the same module instance.
 * Fatal on any failure: a load that carried on would reach for cdn.jsdelivr.net
 * and hang or 404 on an offline machine.
 */
async function pointOrtAtLocalWasm(): Promise<void> {
  const mod: any = await import('onnxruntime-web');
  const ort = mod.default ?? mod;
  requireLocalOrtWasmPaths(ort, (self as any).location?.href);
  console.log('[ParakeetWorker] ORT wasm served from the app bundle');
}

async function init(
  backend: 'webgpu-hybrid' | 'wasm',
  encoderQuant: 'fp32' | 'fp16',
  spec: LoadSpec,
  injectedCanary?: CanaryClip,
): Promise<void> {
  // Self-check for the COOP/COEP fix. If this logs false in a packaged build,
  // SharedArrayBuffer is unavailable and the WASM decoder is pinned to a single
  // thread on EVERY transcription, so it is worth one log line.
  const isolated = (self as any).crossOriginIsolated === true;
  console.log(
    `[ParakeetWorker] crossOriginIsolated=${isolated} ` +
    `sharedArrayBuffer=${typeof SharedArrayBuffer !== 'undefined'}` +
    (isolated ? '' : ' — WASM decode will be single-threaded'),
  );

  await pointOrtAtLocalWasm();

  const loss = createDeviceLossWatch();
  lossWatch = loss;
  lossWatchDevice = null;
  gateGpu = null;
  const env: LoaderEnv = {
    backend,
    encoderQuant,
    loss,
    watchGpuDevice: () => watchGpuDevice(loss),
    deviceAlive: async () => lossWatchDevice !== null && !(await loss.wasLost()),
    adopt: (loaded) => { model = loaded; },
    onProgress: (p) => {
      const mb = (p.loaded / 1024 / 1024).toFixed(1);
      const totalMb = (p.total / 1024 / 1024).toFixed(1);
      console.log(`[ParakeetWorker] Downloading ${p.file}: ${mb}/${totalMb} MB (${p.pct}%)`);
      self.postMessage({ type: 'download-progress', file: p.file, loaded: p.loaded, total: p.total, pct: p.pct });
    },
  };

  // GPU load proof (load-proof.ts): the canary clip, then (device loaders) the default-limits and reference decodes BEFORE the
  // production load, so the production model is the one left loaded and only one GPU engine is alive at a time.
  const plan = proofFor(getLoader(spec.loader)?.loadProof, backend);
  const skipProof = !!plan && skipLoadProof();
  const canary: CanaryClip | null = plan && !skipProof ? (injectedCanary ?? await loadCanaryClip()) : null;
  let pre: PreRun[] = [];
  if (canary && plan?.kind === 'differential') {
    pre = await runPreProbes(loadWithSpec, spec, env, canary, async () => {
      model = null;
      try { lossWatchDevice?.destroy(); } catch { /* ok */ }
      lossWatchDevice = null; gateGpu = null;
    }, plan.wasmReference);
  }

  const result = await loadWithSpec(spec, env);
  if (!result.ok) {
    // The loader's refusal, not the GPU's: phase 'loader' is never capability
    // evidence, so it can never count as an fp16 strike.
    model = null;
    self.postMessage({ type: 'error', message: result.error, phase: 'loader', code: result.code });
    return;
  }
  model = result.model;
  let proof: Proof | undefined;
  if (plan) {
    try {
      proof = canary ? await finishProof(plan, result.model, canary, pre, Number((spec.loaderOptions as any)?.canaryMaxWer) || undefined) : skippedProof('test flag __mvpSkipLoadProof');
    } catch (e) {
      try { await result.model.release?.(); } catch { /* ok */ }
      model = null;
      throw e;
    }
    console.log(`[ParakeetWorker] load proof: canaryWer=${proof.canaryWer} rtf=${proof.rtf} words=${proof.canaryWords} silenceWords=${proof.silenceWords} differential=${proof.differential.state}`);
  }
  console.log('[ParakeetWorker] Ready');
  self.postMessage({ type: 'ready', modelId: spec.modelId, ...gpuFacts(), ...(proof ? { proof } : {}) });
}

/**
 * Watch for WebGPU device loss. On hybrid-GPU laptops the device can be lost on
 * a driver/TDR reset; without this it surfaces as an opaque hung session.
 * onnxruntime-web (which owns the inference device) is nested under parakeet.js
 * and not importable here, so we watch a device acquired from navigator.gpu — a
 * true hardware/driver reset invalidates the whole adapter, so this device's
 * loss is a reliable proxy. Best-effort.
 */
function gpuFacts(): Record<string, unknown> {
  const g = gateGpu as OrtDevice | null;
  return g ? { gpu: { adapter: g.adapter, features: g.adapter.features, limits: g.adapter.limits } } : {};
}

async function watchGpuDevice(loss: ReturnType<typeof createDeviceLossWatch>): Promise<void> {
  // GPU gate: no adapter, or a software adapter outside the test flag, REFUSES here (before any session).
  // That error is not swallowed: a GPU row never quietly continues without a real GPU.
  if (!(navigator as any).gpu) throw new Error('GPU unavailable: this window has no WebGPU (navigator.gpu is missing)');
  const dev = await acquireOrtDevice({ limitsMode: 'adapter-max' });
  gateGpu = dev;
  console.log(`[ParakeetWorker] GPU gate: adapter ${dev.adapter.vendor}/${dev.adapter.architecture} "${dev.adapter.description}" fallback=${dev.adapter.fallback} shader-f16=${dev.shaderF16} maxStorageBufferBindingSize=${dev.grantedLimits.maxStorageBufferBindingSize}`);
  lossWatchDevice = dev.device;
  // Only an unexpected loss (the driver/TDR reset case) gets here.
  loss.watch(lossWatchDevice, (info: any) => {
    console.error(`[ParakeetWorker] WebGPU device lost: reason=${info?.reason} ${errorForLog(info?.message || '')}`);
    model = null;
    self.postMessage({ type: 'device-lost', reason: info?.reason, message: info?.message });
  });
}

async function transcribe(audio: Float32Array, sampleRate: number, words = false): Promise<void> {
  if (!model) {
    // Only a loss (or a teardown) empties a worker that had a model.
    self.postMessage({ type: 'error', message: 'Model not loaded', phase: 'device' });
    return;
  }

  model.reset?.();
  const t0 = performance.now();
  const result = await model.transcribe(audio, sampleRate, words ? { words: true } : undefined);
  const elapsedMs = Math.round(performance.now() - t0);

  self.postMessage({
    type: 'transcription-result',
    text: result.text,
    ...(result.words ? { words: result.words } : {}),
    processingTime: result.processingTimeMs ?? elapsedMs, // fall back to our own timer
    confidence: result.confidence,
    metrics: result.metrics ?? {},
  });
}

/** Recorded windows together, where the model can; otherwise one after the other. */
async function transcribeBatch(audios: Float32Array[], sampleRate: number, words = false): Promise<void> {
  if (!model) {
    self.postMessage({ type: 'error', message: 'Model not loaded', phase: 'device' });
    return;
  }
  model.reset?.();
  const options = words ? { words: true } : undefined;
  let results;
  if (model.transcribeBatch) results = await model.transcribeBatch(audios, sampleRate, options);
  else {
    results = [];
    for (const audio of audios) { model.reset?.(); results.push(await model.transcribe(audio, sampleRate, options)); }
  }
  self.postMessage({ type: 'transcription-batch-result', results: results.map((r) => ({ text: r.text, ...(r.words ? { words: r.words } : {}) })) });
}

async function stream(audio: Float32Array, start: boolean, end: boolean): Promise<void> {
  if (!model?.openStream) {
    self.postMessage({ type: 'error', message: model ? 'This model does not stream' : 'Model not loaded', phase: model ? 'loader' : 'device' });
    return;
  }
  if (start || !openStream) openStream = model.openStream();
  const current = openStream;
  if (end) openStream = null;
  self.postMessage({ type: 'stream-result', text: await current.feed(audio, { final: end }) });
}

function dispose(): void {
  openStream = null;
  if (model) {
    try { model.reset?.(); } catch { /* ok */ }
    model = null;
  }
  if (lossWatchDevice) {
    try { lossWatchDevice.destroy(); } catch { /* ok */ }
    lossWatchDevice = null;
  }
  gateGpu = null;
  console.log('[ParakeetWorker] Disposed');
}
