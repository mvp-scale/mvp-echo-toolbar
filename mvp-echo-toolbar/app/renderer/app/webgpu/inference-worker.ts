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
 *   { type: 'dispose' }
 *
 * Messages OUT:
 *   { type: 'ready', modelId }
 *   { type: 'transcription-result', text, words?, processingTime, confidence, metrics }
 *   { type: 'error', message, phase?, code? }   code = why a loader refused
 */

import { LoadError, createDeviceLossWatch, errorForLog } from './failure-kind';
import { loadWithSpec, specFromMessage } from './loaders';
import type { LoadSpec, LoadedModel, LoaderEnv } from './loaders';
import { ortWasmPaths, applyOrtWasmPaths } from './ort-wasm';

let model: LoadedModel | null = null;
// Held reference to the device we watch for loss — keeps it from being GC'd
// (a GC'd device resolves `.lost` with reason 'destroyed', which we ignore).
let lossWatchDevice: any = null;
let lossWatch = createDeviceLossWatch();

self.onmessage = async (event: MessageEvent) => {
  const msg = event.data;
  try {
    switch (msg.type) {
      case 'init':
        await init(msg.backend || 'wasm', msg.encoderQuant || 'fp32', specFromMessage(msg));
        break;
      case 'transcribe':
        await transcribe(msg.audio, msg.sampleRate, msg.words === true);
        break;
      case 'dispose':
        dispose();
        break;
    }
  } catch (err) {
    const lostDevice = msg.type === 'transcribe' && await lossWatch.wasLost();
    self.postMessage({
      type: 'error',
      message: err instanceof Error ? err.message : String(err),
      ...(err instanceof LoadError ? { phase: err.phase, bytesVerified: err.bytesVerified } : {}),
      ...(lostDevice ? { phase: 'device' } : {}),
    });
  }
};

/**
 * Point ONNX Runtime at the wasm files shipped in this build, BEFORE any session
 * exists. parakeet.js only fills in a CDN url when nothing is set. The alias in
 * vite.config.ts makes this import and parakeet.js's the same module instance.
 * Best effort: a failure here is logged, and the load then reports its own.
 */
async function pointOrtAtLocalWasm(): Promise<void> {
  try {
    const mod: any = await import('onnxruntime-web');
    const ort = mod.default ?? mod;
    const paths = ortWasmPaths((self as any).location?.href);
    if (applyOrtWasmPaths(ort, paths)) console.log('[ParakeetWorker] ORT wasm served from the app bundle');
  } catch (e) {
    console.warn(`[ParakeetWorker] could not set the local ORT wasm path: ${errorForLog(e)}`);
  }
}

async function init(
  backend: 'webgpu-hybrid' | 'wasm',
  encoderQuant: 'fp32' | 'fp16',
  spec: LoadSpec,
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

  const result = await loadWithSpec(spec, env);
  if (!result.ok) {
    // The loader's refusal, not the GPU's: phase 'loader' is never capability
    // evidence, so it can never count as an fp16 strike.
    model = null;
    self.postMessage({ type: 'error', message: result.error, phase: 'loader', code: result.code });
    return;
  }
  model = result.model;
  console.log('[ParakeetWorker] Ready');
  self.postMessage({ type: 'ready', modelId: spec.modelId });
}

/**
 * Watch for WebGPU device loss. On hybrid-GPU laptops the device can be lost on
 * a driver/TDR reset; without this it surfaces as an opaque hung session.
 * onnxruntime-web (which owns the inference device) is nested under parakeet.js
 * and not importable here, so we watch a device acquired from navigator.gpu — a
 * true hardware/driver reset invalidates the whole adapter, so this device's
 * loss is a reliable proxy. Best-effort.
 */
async function watchGpuDevice(loss: ReturnType<typeof createDeviceLossWatch>): Promise<void> {
  if (!(navigator as any).gpu) return;
  try {
    const adapter = await (navigator as any).gpu.requestAdapter();
    lossWatchDevice = adapter ? await adapter.requestDevice() : null;
    // Only an unexpected loss (the driver/TDR reset case) gets here.
    loss.watch(lossWatchDevice, (info: any) => {
      console.error(`[ParakeetWorker] WebGPU device lost: reason=${info?.reason} ${errorForLog(info?.message || '')}`);
      model = null;
      self.postMessage({ type: 'device-lost', reason: info?.reason, message: info?.message });
    });
  } catch {
    /* couldn't acquire a watch device — skip, recovery still happens reactively */
  }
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

function dispose(): void {
  if (model) {
    try { model.reset?.(); } catch { /* ok */ }
    model = null;
  }
  if (lossWatchDevice) {
    try { lossWatchDevice.destroy(); } catch { /* ok */ }
    lossWatchDevice = null;
  }
  console.log('[ParakeetWorker] Disposed');
}
