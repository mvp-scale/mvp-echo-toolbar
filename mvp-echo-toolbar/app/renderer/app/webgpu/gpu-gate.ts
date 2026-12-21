/**
 * GPU gate, renderer half (wave 4, lane P). Three jobs, all fail-loud:
 *  1. EngineSlot: exactly one GPU engine alive at a time (the lab's tab crashed when a second WebGPU engine loaded).
 *  2. begin/finish around a GPU load: the "probe started" sentinel is written in main BEFORE the first GPU session
 *     and cleared only when the load proof ends (finish). A process that dies in between leaves it; main marks the
 *     row failed at the next start and does not retry (app/main/gpu-record.js).
 *  3. decide(): ask main whether this machine already failed this row (so a crash never becomes a retry loop).
 * Refusal of "no adapter / software adapter" lives in ort-device.ts (acquireOrtDevice) and app/main/gpu-probe.js.
 * Nothing here records transcript text.
 */
import { describeFailure } from './failure-kind';

export type GateResult = 'ok' | 'slow' | 'failed' | 'crashed' | 'inconclusive';

export interface GateInfo {
  model_id: string; variant?: string | null;
  adapter?: { vendor: string; architecture: string; description: string; fallback: boolean | null } | null;
  features?: string[] | null; limits?: Record<string, number> | null; file_sha256s?: Record<string, string> | null;
}
export interface GateFinish {
  model_id?: string; variant?: string | null; result: GateResult; load_ms?: number | null; canary_wer?: number | null;
  decode_rtf?: number | null; error_text?: string | null;
  /** load-proof.ts Differential: {state:'ran'|'not-possible'|'skipped', ...}; no transcript text. */
  differential?: unknown;
  adapter?: GateInfo['adapter']; features?: string[] | null; limits?: Record<string, number> | null;
}
export interface GateBridge {
  begin(info: GateInfo): Promise<{ success: boolean; error?: string }>;
  finish(r: GateFinish): Promise<{ success: boolean; error?: string }>;
  decide(a: { model_id: string; variant?: string | null; adapter?: GateInfo['adapter'] }): Promise<{ success: boolean; data?: { allow: boolean; reason: string | null }; error?: string }>;
}

/** Decode time over audio time above this is `slow`: the row loads and is right but cannot keep up. */
export const SLOW_RTF = 1;

/** `canaryWer === null` means "no canary ran": a failure when `requireCanary`, otherwise ok-unmeasured (recorded as null, never as 0). */
export function classifyResult(o: { canaryWer: number | null; maxWer: number; rtf: number | null; requireCanary?: boolean }): GateResult {
  if (o.canaryWer === null) { if (o.requireCanary !== false) return 'failed'; }
  else if (o.canaryWer > o.maxWer) return 'failed';
  if (o.rtf !== null && o.rtf > SLOW_RTF) return 'slow';
  return 'ok';
}

export function bridgeFromWindow(w: any = globalThis): GateBridge | null {
  const g = w?.electronAPI?.gpuGate;
  return g && typeof g.begin === 'function' ? g as GateBridge : null;
}

/** One GPU engine alive at a time. acquire() THROWS when another is alive; it never evicts silently. */
export class EngineSlot {
  private holder: string | null = null;
  acquire(id: string): void {
    if (this.holder !== null) throw new Error(`a second GPU engine was requested while "${this.holder}" is still loaded; unload it first (one GPU engine at a time)`);
    this.holder = id;
  }
  release(id?: string): void { if (id === undefined || this.holder === id) this.holder = null; }
  get alive(): string | null { return this.holder; }
}

export const gpuSlot = new EngineSlot();

/** Ask main whether to try this row. Throws with the plain reason when it must not be retried. */
export async function assertMayTry(bridge: GateBridge | null, info: GateInfo): Promise<void> {
  if (!bridge) return; // no main to ask (tests, rig): the caller records nothing
  const r = await bridge.decide({ model_id: info.model_id, variant: info.variant ?? null, adapter: info.adapter ?? null });
  if (!r.success) throw new Error(`GPU gate could not read its record: ${r.error ?? 'unknown error'}`);
  if (r.data && r.data.allow === false) throw new Error(r.data.reason ?? 'GPU row not retried on this machine');
}

/**
 * Run `load` between begin and finish. `load` resolves with the measured proof numbers on success, or throws.
 * A throw clears the sentinel and records `failed` ONLY when it is evidence about the GPU: a capability failure
 * (failure-kind.ts) or a load proof the GPU ran and got wrong. Anything else (a missing canary clip, a download, a
 * device loss, a cancel) records `inconclusive`, which decide() lets through, so a defect that is not the GPU's can
 * never lock a model out on this machine. A process death leaves the sentinel.
 */
export async function gatedLoad<T extends { canaryWer: number | null; rtf: number | null; loadMs: number | null; differential?: unknown }>(
  bridge: GateBridge | null, info: GateInfo, maxWer: number, load: () => Promise<T>, requireCanary = true, slot: EngineSlot = gpuSlot,
): Promise<T> {
  await assertMayTry(bridge, info);
  slot.acquire(info.model_id);
  if (bridge) {
    const b = await bridge.begin(info);
    if (!b.success) { slot.release(info.model_id); throw new Error(`GPU gate: ${b.error ?? 'could not write the probe sentinel'}`); }
  }
  try {
    const out = await load();
    const result = classifyResult({ canaryWer: out.canaryWer, maxWer, rtf: out.rtf, requireCanary });
    await bridge?.finish({ model_id: info.model_id, variant: info.variant ?? null, result, load_ms: out.loadMs, canary_wer: out.canaryWer, decode_rtf: out.rtf, differential: out.differential ?? null, adapter: info.adapter, features: info.features, limits: info.limits });
    if (result === 'failed') { slot.release(info.model_id); throw new Error(`the load proof failed: canary WER ${out.canaryWer} is not within ${maxWer}`); }
    return out;
  } catch (e: any) {
    const msg = String(e?.message ?? e).slice(0, 500);
    if (!/^the load proof failed/.test(msg)) {
      const evidence = (e as any)?.proofFailed === true || describeFailure(e).kind === 'capability';
      await bridge?.finish({ model_id: info.model_id, variant: info.variant ?? null, result: evidence ? 'failed' : 'inconclusive', error_text: msg, adapter: info.adapter, features: info.features, limits: info.limits });
    }
    slot.release(info.model_id);
    throw e;
  }
}
