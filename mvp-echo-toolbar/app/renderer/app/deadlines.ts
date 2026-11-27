/**
 * Every renderer deadline and retry bound, in one place, plus the one helper
 * that enforces them.
 *
 * NO WINDOWS BASELINE EXISTS YET (FULL_SCAN_PLAN Phase 0). Each deadline is a
 * backstop against "never", not a performance target, so all are deliberately
 * generous: a cold 1.2GB load on a 4GB card is legitimately slow. Tighten only
 * from measured [timing] lines.
 *
 * A deadline expiring means "unknown, retry later". It is never a capability
 * verdict: nothing is persisted, deleted or downgraded because of one.
 */

/** Strikes before automatic retries stop. */
export const INIT_MAX_STRIKES = 3;

/** Retry delay after strike 1; each later one multiplies by the factor (5s, 20s). */
export const INIT_BACKOFF_BASE_MS = 5_000;
export const INIT_BACKOFF_FACTOR = 4;

/**
 * Quiet time after the last failure before the strikes are forgiven. Long enough
 * that a hopeless machine makes at most 3 attempts per window. No timer runs for
 * it, so it heals nothing by itself (offline at launch included): it only applies
 * when the next trigger arrives (engine:state, main's init IPC, or the hotkey).
 */
export const INIT_STRIKE_COOLDOWN_MS = 5 * 60_000;

/** Gap after a failure before a hotkey press forces an attempt (unchanged 15s). */
export const INIT_USER_RETRY_COOLDOWN_MS = 15_000;

/**
 * navigator.gpu.requestAdapter(). Normally milliseconds; waking a sleeping dGPU
 * or sitting through a driver reset takes seconds. 60s is far past both.
 */
export const GPU_ADAPTER_DEADLINE_MS = 60_000;

/** One trivial IPC round trip. The answer is only used in a log line. */
export const APP_VERSION_DEADLINE_MS = 10_000;

/** storage.persist() is best-effort; on expiry the load proceeds without it. */
export const PERSIST_DEADLINE_MS = 10_000;

/**
 * Whole of prepareModelCache(). Its slow case is an IndexedDB clear of up to
 * ~2.4GB of blobs on a slow disk. Includes the persist() window above.
 */
export const CACHE_PREP_DEADLINE_MS = 120_000;

/**
 * SILENCE (not total time) allowed on model:ensure, rearmed by every download
 * progress change. Only a backstop: main's per-chunk stall timers are the real
 * bound and must fire first. It is long because main may be legitimately quiet
 * from here: progress is not broadcast for a model that is no longer selected,
 * and the post-download steps report nothing.
 */
export const MODEL_ENSURE_SILENCE_MS = 10 * 60_000;

export interface Clock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

// Looked up at call time so test timer mocks apply.
export const realClock: Clock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (h) => globalThis.clearTimeout(h as ReturnType<typeof setTimeout>),
};

export class DeadlineError extends Error {
  constructor(label: string, ms: number) {
    super(`${label} timed out after ${ms}ms`);
    this.name = 'DeadlineError';
  }
}

export interface ActivitySignal {
  ping(): void;
  subscribe(fn: () => void): () => void;
  size(): number;
}

/** "Something is still happening" — rearms whatever deadline is listening. */
export function createActivitySignal(): ActivitySignal {
  const listeners = new Set<() => void>();
  return {
    ping: () => listeners.forEach((fn) => fn()),
    subscribe: (fn) => {
      listeners.add(fn);
      return () => { listeners.delete(fn); };
    },
    size: () => listeners.size,
  };
}

/**
 * Settle with `work`, or reject with DeadlineError after `ms`. With `activity`,
 * `ms` measures silence. This does NOT cancel `work`; it only stops waiting.
 */
export function withDeadline<T>(
  work: PromiseLike<T> | T,
  ms: number,
  label: string,
  { activity, clock = realClock }: { activity?: ActivitySignal; clock?: Clock } = {},
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let timer: unknown;
    const arm = () => {
      clock.clearTimeout(timer);
      timer = clock.setTimeout(() => { done(); reject(new DeadlineError(label, ms)); }, ms);
    };
    const unsubscribe = activity?.subscribe(arm);
    const done = () => { clock.clearTimeout(timer); unsubscribe?.(); };
    arm();
    Promise.resolve(work).then(
      (value) => { done(); resolve(value); },
      (error) => { done(); reject(error); },
    );
  });
}

/**
 * Did an init failure say nothing about what this GPU can do? Used to keep fp16
 * from being condemned. A deadline is always in this class.
 */
export function isTransportFailure(error: unknown): boolean {
  if (error instanceof DeadlineError) return true;
  const msg = error instanceof Error ? error.message : String(error);
  return /fetch|network|CORS|ERR_|timed out|sent nothing/i.test(msg);
}
