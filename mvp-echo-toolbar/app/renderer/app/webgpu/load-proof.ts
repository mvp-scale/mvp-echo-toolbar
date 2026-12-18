/**
 * The GPU load proof (wave 4). Runs in the inference worker around a GPU row's load, before `ready` is posted, so a
 * failure is a thrown error and the gate records `failed` with the text. One engine at a time throughout.
 *
 *   1. device-capable loaders (whistle-js, fluid-mini, cohere): load once with DEFAULT device limits, decode the
 *      canary, release (and, for Whistle, also a WASM reference run); then the production load (adapter-max) is decoded
 *      and every text is compared (compareCanaryTexts). Any difference throws 'differential canary: text differs ...'.
 *   2. canary WER vs the reference text must be within a bound; 1 s of silence must give 0 words; rtf is measured.
 *   3. parakeet-js rows (v2, Redux) cannot take a device, so the differential is recorded 'not-possible' with the reason.
 * Never carries transcript text out: counts, WER, hashes only.
 *
 * Proof shape sent with `ready` (and read by the orchestrator, then recorded by the gate):
 *   proof: { canaryWer: number|null, rtf: number|null, canaryWords: number|null, silenceWords: number|null,
 *            differential: { state:'ran', runs:[{label,words,hash,ms}], maxWer, referenceRan }
 *                        | { state:'not-possible', reason } | { state:'skipped', reason } }
 */
import { compareCanaryTexts, normalizeText, wordErrorRate, type CanaryReport } from './differential-canary';
import type { LoadResult, LoadSpec, LoaderEnv, LoadedModel } from './loaders/types';
import type { CanaryClip } from './canary-clip';

export const DEVICE_LOADERS = new Set(['whistle-js', 'fluid-mini', 'cohere']);
/** Loaders proven on their one production load: canary and silence, no differential run. */
export const CANARY_ONLY_LOADERS: Readonly<Record<string, string>> = {
  'nemotron-stream': 'the streaming model is loaded once: default limits were never measured for it',
};
/** Loaders whose row can also run on the WASM provider with the same files. */
export const WASM_REFERENCE_LOADERS = new Set(['whistle-js']);
export const DEFAULT_CANARY_MAX_WER = 0.15;

export type Differential =
  | { state: 'ran'; runs: CanaryReport['runs']; maxWer: number; referenceRan: boolean }
  | { state: 'not-possible'; reason: string }
  | { state: 'skipped'; reason: string };

export interface Proof {
  canaryWer: number | null; rtf: number | null; canaryWords: number | null; silenceWords: number | null; differential: Differential;
}

/** Explicit test flag: set by the worker harness. Nothing in the app sets it. */
export function skipLoadProof(): boolean { return (globalThis as any).__mvpSkipLoadProof === true; }

export function proofKind(loader: string, backend: string): 'none' | 'device' | 'parakeet' | 'canary' {
  if (!backend.startsWith('webgpu')) return 'none';
  if (CANARY_ONLY_LOADERS[loader]) return 'canary';
  return DEVICE_LOADERS.has(loader) ? 'device' : loader === 'parakeet-js' ? 'parakeet' : 'none';
}

export interface PreRun { label: 'default' | 'reference'; text: string; ms: number }
type Loader = (spec: LoadSpec, env: LoaderEnv) => Promise<LoadResult>;

async function decodeOnce(model: LoadedModel, canary: CanaryClip): Promise<{ text: string; ms: number; decodeMs: number }> {
  const t0 = performance.now();
  model.reset?.();
  const r = await model.transcribe(canary.pcm, canary.rate);
  return { text: r.text, ms: Math.round(performance.now() - t0), decodeMs: r.processingTimeMs ?? Math.round(performance.now() - t0) };
}

async function loadDecodeRelease(load: Loader, spec: LoadSpec, env: LoaderEnv, canary: CanaryClip, label: PreRun['label'], afterLoad: () => Promise<void>): Promise<PreRun> {
  const r = await load(spec, env);
  if (!r.ok) throw new Error(`differential canary: the ${label} load was refused: ${r.error}`);
  try { return { label, ...(({ text, ms }) => ({ text, ms }))(await decodeOnce(r.model, canary)) }; }
  finally { try { await r.model.release?.(); } catch { /* best effort */ } await afterLoad(); }
}

/** The runs that must happen BEFORE the production load (so the production model is the one left loaded). */
export async function runPreProbes(load: Loader, spec: LoadSpec, env: LoaderEnv, canary: CanaryClip, afterLoad: () => Promise<void>): Promise<PreRun[]> {
  const out: PreRun[] = [];
  out.push(await loadDecodeRelease(load, { ...spec, loaderOptions: { ...(spec.loaderOptions ?? {}), limitsMode: 'default' } }, env, canary, 'default', afterLoad));
  if (WASM_REFERENCE_LOADERS.has(spec.loader) && spec.variant !== 'fp16') { // the fp16 encoder cannot run on wasm: no reference for it
    out.push(await loadDecodeRelease(load, spec, { ...env, backend: 'wasm' }, canary, 'reference', afterLoad));
  }
  return out;
}

/** After the production load: decode the canary and silence, check WER, silence and the differential. Throws loudly. */
export async function finishProof(kind: 'device' | 'parakeet' | 'canary', model: LoadedModel, canary: CanaryClip, pre: PreRun[], maxWer = DEFAULT_CANARY_MAX_WER, loader = ''): Promise<Proof> {
  const a = await decodeOnce(model, canary);
  const words = normalizeText(a.text);
  const canaryWer = wordErrorRate(normalizeText(canary.reference), words);
  const seconds = canary.pcm.length / canary.rate;
  const rtf = Math.round(((a.decodeMs / 1000) / seconds) * 1000) / 1000;
  if (canaryWer > maxWer) throw new Error(`load proof failed: canary WER ${canaryWer.toFixed(3)} is not within ${maxWer}`);
  model.reset?.();
  const silence = await model.transcribe(new Float32Array(canary.rate), canary.rate);
  const silenceWords = normalizeText(silence.text).length;
  if (silenceWords > 0) throw new Error(`load proof failed: 1 s of silence produced ${silenceWords} word(s)`);
  let differential: Differential;
  if (kind === 'parakeet') {
    differential = { state: 'not-possible', reason: 'parakeet.js takes no device, so default-limits vs adapter-max cannot be run; its WASM reference needs a different (int8) encoder file this row does not install' };
  } else if (kind === 'canary') {
    differential = { state: 'not-possible', reason: CANARY_ONLY_LOADERS[loader] ?? 'one load only' };
  } else {
    const rep = compareCanaryTexts([{ label: 'adapter-max', text: a.text, ms: a.ms }, ...pre.map((p) => ({ label: p.label, text: p.text, ms: p.ms }))]);
    differential = { state: 'ran', runs: rep.runs, maxWer: rep.maxWer, referenceRan: rep.referenceRan };
  }
  return { canaryWer, rtf, canaryWords: words.length, silenceWords, differential };
}

export const skippedProof = (reason: string): Proof => ({ canaryWer: null, rtf: null, canaryWords: null, silenceWords: null, differential: { state: 'skipped', reason } });
