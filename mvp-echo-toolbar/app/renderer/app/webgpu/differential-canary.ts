/**
 * Differential canary: the detector for the silent-zero class of bug (ORT #33755, SkipLayerNormalization zeros past
 * the binding limit). The same short clip is decoded (a) with adapter-max device limits, (b) with default limits and,
 * when the caller has one, (c) by the WASM/CPU reference. Normalised text that differs between any two runs means a
 * bug is active on this machine: throw, loudly. Never log or return transcript text: word counts, WER and an FNV hash only.
 */
import type { LoadResult, LoadSpec, LoaderEnv, LoadedModel } from './loaders/types';

export type CanaryLabel = 'adapter-max' | 'default' | 'reference';
export interface CanaryRunSpec { label: CanaryLabel; run: () => Promise<string> }
export interface CanaryRunResult { label: CanaryLabel; words: number; hash: string; ms: number }
export interface CanaryReport { ok: true; runs: CanaryRunResult[]; maxWer: number; referenceRan: boolean }

export class DifferentialCanaryError extends Error {
  constructor(msg: string, readonly report: Omit<CanaryReport, 'ok'> & { ok: false }) { super(msg); this.name = 'DifferentialCanaryError'; }
}

export function normalizeText(t: string): string[] {
  return String(t ?? '').toLowerCase().replace(/[^\p{L}\p{N}\s']/gu, ' ').split(/\s+/).filter(Boolean);
}
export function fnv1a(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return h.toString(16).padStart(8, '0');
}
export function wordErrorRate(ref: string[], hyp: string[]): number {
  if (!ref.length) return hyp.length ? 1 : 0;
  let prev = Array.from({ length: hyp.length + 1 }, (_, i) => i);
  for (let i = 1; i <= ref.length; i++) {
    const cur = [i];
    for (let j = 1; j <= hyp.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (ref[i - 1] === hyp[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[hyp.length] / ref.length;
}

/** Compare finished runs (first = baseline). Throws the loud error on a mismatch. Used by runDifferentialCanary and by the worker's load proof. */
export function compareCanaryTexts(done: Array<{ label: CanaryLabel; text: string; ms: number }>, maxWerAllowed = 0): CanaryReport {
  if (done.length < 2) throw new Error('differential canary: needs at least two runs (adapter-max and default, or a reference)');
  const texts = done.map((d) => normalizeText(d.text));
  const runs: CanaryRunResult[] = done.map((d, i) => ({ label: d.label, words: texts[i].length, hash: fnv1a(texts[i].join(' ')), ms: d.ms }));
  let maxWer = 0;
  for (let i = 1; i < texts.length; i++) maxWer = Math.max(maxWer, wordErrorRate(texts[0], texts[i]));
  const referenceRan = done.some((d) => d.label === 'reference');
  if (maxWer > maxWerAllowed) {
    const summary = runs.map((r) => `${r.label}: ${r.words} words, hash ${r.hash}`).join('; ');
    throw new DifferentialCanaryError(
      `differential canary: text differs between runs (max word difference ${(maxWer * 100).toFixed(1)}%, allowed ${(maxWerAllowed * 100).toFixed(1)}%): ${summary}. A limit-dependent GPU bug is active on this machine; this row is failed here.`,
      { ok: false, runs, maxWer, referenceRan },
    );
  }
  return { ok: true, runs, maxWer, referenceRan };
}

/** Run every spec in order (one at a time: one GPU engine alive at once) and compare to the first. */
export async function runDifferentialCanary(specs: CanaryRunSpec[], opts: { maxWer?: number } = {}): Promise<CanaryReport> {
  if (specs.length < 2) throw new Error('differential canary: needs at least two runs (adapter-max and default, or a reference)');
  const done: Array<{ label: CanaryLabel; text: string; ms: number }> = [];
  for (const s of specs) { const t0 = Date.now(); const text = await s.run(); done.push({ label: s.label, text, ms: Date.now() - t0 }); }
  return compareCanaryTexts(done, opts.maxWer ?? 0);
}

export interface CanaryLoaderDeps {
  load: (spec: LoadSpec, env: LoaderEnv) => Promise<LoadResult>;
  /** Drop the loaded model and its GPU device before the next run (the worker's unload). Required: one engine at a time. */
  unload: (m: LoadedModel) => Promise<void>;
}

/** A run thunk that loads `spec` with the given limits mode, decodes the clip, and unloads. A refusal throws (never skips). */
export function loaderRun(deps: CanaryLoaderDeps, spec: LoadSpec, env: LoaderEnv, clip: Float32Array, rate: number,
  label: 'adapter-max' | 'default'): CanaryRunSpec {
  return {
    label,
    run: async () => {
      const r = await deps.load({ ...spec, loaderOptions: { ...(spec.loaderOptions ?? {}), limitsMode: label } }, env);
      if (!r.ok) throw new Error(`differential canary: the ${label} load was refused: ${r.error}`);
      try { return (await r.model.transcribe(clip, rate)).text; } finally { await deps.unload(r.model); }
    },
  };
}
