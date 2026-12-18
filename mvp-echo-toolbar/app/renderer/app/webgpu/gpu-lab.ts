/**
 * Renderer half of `--gpu-lab` (lane R). The main-process half (app/main/gpu-lab.js) owns the ladder; this file only
 * answers one step at a time through `window.__gpuLab`. Nothing here prints or returns transcript text: only word
 * counts, WER, and a hash of the normalised text (so two runs can be compared).
 *
 * A step never throws: it returns `{ ok:false, failedAt, error }` with the exact error, so the ladder can go on.
 */
import { getLoader } from './loaders/index';
import { acquireOrtDevice, isSoftwareAdapter, readAdapterFacts, releaseOrtDevice, setAllowSoftwareGpu } from './ort-device';
import type { LoadSpec, LoadedModel } from './loaders/types';

export type LimitsMode = 'adapter-max' | 'default';

export interface RowStepParams {
  spec: LoadSpec;
  quant: 'fp16' | 'fp32' | 'int8';
  limitsMode: LimitsMode;
  software: boolean;
  wavB64: string;
  refText: string;
  /** WER bound for the canary (the acceptance rule of the round-3 checklist). */
  maxWer: number;
}

const normalize = (s: string) => String(s ?? '').toLowerCase().replace(/[^a-z0-9'\s]/g, ' ').replace(/'/g, '').replace(/\s+/g, ' ').trim();
const wordsOf = (s: string) => { const n = normalize(s); return n ? n.split(' ') : []; };

export function werOf(reference: string, hypothesis: string): number {
  const r = wordsOf(reference), h = wordsOf(hypothesis);
  if (!r.length) return h.length ? 1 : 0;
  let prev = Array.from({ length: h.length + 1 }, (_, j) => j);
  for (let i = 1; i <= r.length; i++) {
    const cur = [i];
    for (let j = 1; j <= h.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (r[i - 1] === h[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[h.length] / r.length;
}

/** FNV-1a over the normalised text: enough to compare two runs, useless as a transcript. */
export function textHash(s: string): string {
  let h = 0x811c9dc5;
  const n = normalize(s);
  for (let i = 0; i < n.length; i++) { h ^= n.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return h.toString(16).padStart(8, '0');
}

function decodeWav(b64: string): Float32Array {
  const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  const dv = new DataView(bytes.buffer);
  let off = 12;
  while (off + 8 <= dv.byteLength) {
    const id = String.fromCharCode(dv.getUint8(off), dv.getUint8(off + 1), dv.getUint8(off + 2), dv.getUint8(off + 3));
    const sz = dv.getUint32(off + 4, true);
    if (id === 'data') {
      const n = Math.min(sz, dv.byteLength - off - 8) >> 1; const out = new Float32Array(n);
      for (let i = 0; i < n; i++) out[i] = dv.getInt16(off + 8 + 2 * i, true) / 32768;
      return out;
    }
    off += 8 + sz + (sz & 1);
  }
  throw new Error('the reference wav has no data chunk');
}

const errText = (e: unknown) => String((e as any)?.message ?? e).slice(0, 400);

function memory() {
  const m = (performance as any).memory;
  return m ? { usedJSHeapSize: m.usedJSHeapSize, totalJSHeapSize: m.totalJSHeapSize } : null;
}

async function ortInfo(): Promise<{ version: string | null; webgpuDevice: boolean }> {
  try {
    const mod: any = await import('onnxruntime-web'); const ort = mod.default ?? mod;
    return { version: ort.env?.versions?.web ?? null, webgpuDevice: !!ort.env?.webgpu?.device };
  } catch { return { version: null, webgpuDevice: false }; }
}

/** Step 1: what the page can see of the adapter, and what our own gate says about it. */
export async function probe(p: { software: boolean }) {
  setAllowSoftwareGpu(p.software);
  const out: Record<string, unknown> = { ok: false };
  try {
    const gpu = (navigator as any).gpu;
    if (!gpu) { out.error = 'navigator.gpu is missing'; return out; }
    const a = await gpu.requestAdapter({ powerPreference: 'high-performance' });
    if (!a) { out.error = 'no adapter returned'; return out; }
    const facts = readAdapterFacts(a);
    out.adapter = { vendor: facts.vendor, architecture: facts.architecture, description: facts.description, fallback: facts.fallback };
    out.fallbackPropertyExists = typeof a.isFallbackAdapter === 'boolean' || typeof a.info?.isFallbackAdapter === 'boolean';
    out.features = facts.features; out.shaderF16 = facts.features.includes('shader-f16');
    out.limits = facts.limits; out.software = isSoftwareAdapter(facts);
    try { const d = await acquireOrtDevice(); out.gate = { passed: true, grantedLimits: d.grantedLimits }; releaseOrtDevice(d); }
    catch (e) { out.gate = { passed: false, reason: errText(e) }; }
    out.ort = await ortInfo(); out.crossOriginIsolated = (self as any).crossOriginIsolated === true;
    out.ok = true; return out;
  } catch (e) { out.error = errText(e); return out; }
}

function envFor(quant: RowStepParams['quant']) {
  return {
    backend: 'webgpu-hybrid' as const, encoderQuant: (quant === 'fp16' ? 'fp16' : 'fp32') as 'fp16' | 'fp32',
    loss: { wasLost: async () => false } as any, watchGpuDevice: async () => {}, deviceAlive: async () => true,
    adopt: () => {}, onProgress: () => {},
  };
}

/** Make the limits mode visible to the loaders (the helper reads either; lane Q's differential canary uses the same). */
function setLimits(spec: LoadSpec, mode: LimitsMode): LoadSpec {
  (globalThis as any).__mvpLimitsMode = mode;
  return { ...spec, loaderOptions: { ...(spec.loaderOptions ?? {}), limitsMode: mode } };
}

/**
 * One row, one engine: load, warm-up, ref clip (WER bound), second run (determinism), 3 s silence (0 words).
 * Stops at the first failure and says which rung and the exact error. `failedAt` is null on a full pass.
 */
export async function rowStep(p: RowStepParams) {
  setAllowSoftwareGpu(p.software);
  const rec: Record<string, any> = { ok: false, failedAt: null, error: null, limitsMode: p.limitsMode };
  const fail = (at: string, err: string) => { rec.failedAt = at; rec.error = err; return rec; };
  let model: LoadedModel | null = null;
  try {
    const loader = getLoader(p.spec.loader);
    if (!loader) return fail('load', `no loader named ${p.spec.loader}`);
    const audio = decodeWav(p.wavB64); rec.refSec = +(audio.length / 16000).toFixed(2);
    const t0 = performance.now();
    const r = await loader.load(setLimits(p.spec, p.limitsMode), envFor(p.quant));
    rec.loadMs = Math.round(performance.now() - t0);
    if (!r.ok) { rec.refusal = { code: r.code }; return fail('load', `${r.code}: ${r.error}`); }
    model = r.model;
    rec.eps = (model as any).executionProviders ?? model.eps ?? null;
    Object.assign(rec, await ortInfo());
    await model.transcribe(audio, 16000); // warm-up call, discarded
    const t1 = performance.now();
    const x = await model.transcribe(audio, 16000);
    rec.decodeMs = Math.round(performance.now() - t1); rec.decodeRtf = +(rec.decodeMs / 1000 / rec.refSec).toFixed(3);
    rec.words = wordsOf(x.text).length; rec.textHash = textHash(x.text);
    rec.wer = +werOf(p.refText, x.text).toFixed(3);
    if (rec.words === 0) return fail('canary', 'the reference clip produced no words');
    if (rec.wer > p.maxWer) return fail('canary', `WER ${rec.wer} is above the bound ${p.maxWer}`);
    const y = await model.transcribe(audio, 16000);
    rec.deterministic = textHash(y.text) === rec.textHash;
    if (!rec.deterministic) return fail('determinism', 'the second run of the same clip gave different text');
    const s = await model.transcribe(new Float32Array(48000), 16000);
    rec.silenceWords = wordsOf(s.text).length;
    if (rec.silenceWords !== 0) return fail('silence', `${rec.silenceWords} words on 3 s of silence`);
    rec.ok = true; return rec;
  } catch (e) { return fail(rec.failedAt ?? 'load', errText(e)); }
  finally { await unload(model); rec.memory = memory(); }
}

/**
 * Unload as far as the loaders let us: `dispose()` when the model has one, else the reference is just dropped (the
 * loaded model has no dispose API today: reported as `hadDispose:false`). The shared ORT device is NOT destroyed:
 * destroying it here made the next in-page load fail (ORT-Web keeps its device), which is how the app behaves too
 * (it unloads by ending the worker, which the fresh-window cycle mode reproduces).
 */
export async function unload(model: LoadedModel | null): Promise<{ hadDispose: boolean }> {
  const m: any = model; const hadDispose = typeof m?.dispose === 'function';
  try { if (hadDispose) await m.dispose(); } catch { /* best effort */ }
  return { hadDispose };
}

/** One load/unload cycle for step 6 (main samples process memory around each call). */
export async function cycleStep(p: RowStepParams) {
  setAllowSoftwareGpu(p.software);
  const rec: Record<string, any> = { ok: false, error: null };
  let model: LoadedModel | null = null;
  try {
    const loader = getLoader(p.spec.loader);
    if (!loader) { rec.error = `no loader named ${p.spec.loader}`; return rec; }
    const t0 = performance.now();
    const r = await loader.load(setLimits(p.spec, p.limitsMode), envFor(p.quant));
    rec.loadMs = Math.round(performance.now() - t0);
    if (!r.ok) { rec.error = `${r.code}: ${r.error}`; return rec; }
    model = r.model;
    await model.transcribe(new Float32Array(16000), 16000);
    rec.ok = true; return rec;
  } catch (e) { rec.error = errText(e); return rec; }
  finally { const u = await unload(model); rec.hadDispose = u.hadDispose; rec.memory = memory(); }
}

(globalThis as any).__gpuLab = { probe, rowStep, cycleStep, werOf, textHash };
