/**
 * The single-flighted model init, with its retry bound inside it.
 *
 * Three call sites ask for an init (every engine:state broadcast, the
 * webgpu:init-orchestrator IPC, the hotkey). A bound held by one of them is a
 * bound the other two walk around: a failed init reported not-ready, main
 * rebroadcast, and the state handler re-inited at once, without limit. So the
 * strikes and backoff live here and every caller inherits them.
 */
import { singleFlight } from './single-flight';
import {
  INIT_MAX_STRIKES, INIT_BACKOFF_BASE_MS, INIT_BACKOFF_FACTOR,
  INIT_STRIKE_COOLDOWN_MS, INIT_USER_RETRY_COOLDOWN_MS, MAX_LOSS_RELOADS, LOSS_WINDOW_MS,
  realClock, type Clock,
} from './deadlines';
import { switchOn } from './switches';

/** auto = broadcast or main IPC; retry = our backoff timer; user = hotkey. */
export type InitTrigger = 'auto' | 'retry' | 'user';

export interface SelectionRecord {
  engine: string;
  modelId: string;
  /** Bumped by main on each explicit user switch. Absent means unchanged. */
  userSelectSeq?: number;
}

export interface BoundedInitOptions {
  /** One real attempt. Must THROW on failure, and must itself always settle. */
  attempt: () => Promise<void>;
  /** Already ready or loading: nothing to do. */
  isBusy: () => boolean;
  /** Is an init still wanted when a backoff timer fires? */
  shouldRetry: () => boolean;
  /** Reopen the budget of the resource underneath, when strikes are forgiven. */
  resetResourceBudget?: () => void;
  /** Errors that are not a load failure (duplicate init). */
  isNotAFailure?: (error: unknown) => boolean;
  /** Called once per real attempt; `n` counts for the whole session. */
  onAttempt?: (info: { n: number; trigger: InitTrigger; strikes: number }) => void;
  onGiveUp?: () => void;
  clock?: Clock;
}

export function createBoundedInit(options: BoundedInitOptions) {
  const clock = options.clock ?? realClock;
  let strikes = 0;
  let attempts = 0;
  let lastFailureAt: number | null = null;
  let retryAt = 0;
  let retryTimer: unknown = null;
  let selection: { engine: string; modelId: string; seq?: number } | null = null;
  let losses: number[] = [];
  /** Lost with automatic reload switched off: only the user reloads. */
  let lossHeld = false;

  const cancelRetry = () => {
    if (retryTimer !== null) clock.clearTimeout(retryTimer);
    retryTimer = null;
  };

  const forgive = (to: number) => {
    strikes = to;
    retryAt = 0;
    options.resetResourceBudget?.();
  };

  const reset = () => {
    cancelRetry();
    lastFailureAt = null;
    losses = [];
    lossHeld = false;
    forgive(0);
  };

  /** May `trigger` start an attempt now? Applies decay and the user grant. */
  const admit = (trigger: InitTrigger): boolean => {
    const quiet = lastFailureAt === null ? Infinity : clock.now() - lastFailureAt;
    if (strikes > 0 && quiet >= INIT_STRIKE_COOLDOWN_MS && switchOn('strikeReset')) forgive(0);
    if (trigger === 'user') {
      if (quiet < INIT_USER_RETRY_COOLDOWN_MS) return false;
      // Out of strikes: grant exactly one attempt, not a fresh chain.
      if (strikes >= INIT_MAX_STRIKES) {
        if (!switchOn('hotkeyRegrant')) return false;
        forgive(INIT_MAX_STRIKES - 1);
      }
      lossHeld = false;
      return true;
    }
    if (lossHeld || strikes >= INIT_MAX_STRIKES) return false;
    // The timer IS the end of the backoff; timers can fire a millisecond early.
    return trigger === 'retry' || clock.now() >= retryAt;
  };

  let attempting = false;

  const run = singleFlight(async (trigger: InitTrigger) => {
    if (options.isBusy() || !admit(trigger)) return;
    cancelRetry();
    options.onAttempt?.({ n: ++attempts, trigger, strikes });
    try {
      attempting = true;
      await options.attempt();
      strikes = 0;
      retryAt = 0;
      lastFailureAt = null;
    } catch (error) {
      if (options.isNotAFailure?.(error)) return;
      strikes += 1;
      lastFailureAt = clock.now();
      if (strikes >= INIT_MAX_STRIKES) {
        options.onGiveUp?.();
        return;
      }
      const delay = INIT_BACKOFF_BASE_MS * INIT_BACKOFF_FACTOR ** (strikes - 1);
      retryAt = lastFailureAt + delay;
      if (!switchOn('initRetryTimer')) return;
      // One-shot, and only while strikes remain: never a perpetual timer.
      retryTimer = clock.setTimeout(() => {
        retryTimer = null;
        if (options.shouldRetry()) void run('retry');
      }, delay);
    } finally {
      attempting = false;
    }
  });

  return {
    /** Automatic request. Safe to call on every broadcast. */
    init: () => run('auto'),
    /** The user pressed the hotkey while the model was not ready. */
    userRetry: () => run('user'),
    /** Feed every state record. Strikes reset when the user picks an engine. */
    observeSelection(record: SelectionRecord) {
      const prev = selection;
      const seq = record.userSelectSeq;
      selection = { engine: record.engine, modelId: record.modelId, seq: seq ?? prev?.seq };
      if (!prev) return;
      if (prev.engine !== record.engine || prev.modelId !== record.modelId
          || (seq !== undefined && seq !== prev.seq)) {
        reset();
      }
    },
    /**
     * A LOADED model was lost. Each successful reload clears the strikes, so
     * without its own bound a device that dies after every load would reload
     * for ever.
     *
     * @returns false when automatic reloads are used up (only a user retry, a
     *   new selection or the cooldown reopens them) or switched off.
     */
    noteLost(): boolean {
      // Not a strike: a hotkey press must still reload with no re-grant.
      if (!switchOn('gpuLossReload')) {
        cancelRetry();
        lossHeld = true;
        return false;
      }
      const t = clock.now();
      losses = [...losses.filter((at) => t - at < LOSS_WINDOW_MS), t];
      if (losses.length <= MAX_LOSS_RELOADS) return true;
      cancelRetry();
      strikes = INIT_MAX_STRIKES;
      lastFailureAt = t;
      return false;
    },
    reset,
    cancelRetry,
    /**
     * Would a hotkey press, now or after the short gap since a failure, still
     * load? False only with the re-grant switched off and the strikes used up.
     * What the user is told to do hangs on this.
     */
    pressCanRetry(): boolean {
      if (switchOn('hotkeyRegrant') || strikes < INIT_MAX_STRIKES) return true;
      return switchOn('strikeReset') && lastFailureAt !== null
        && clock.now() - lastFailureAt >= INIT_STRIKE_COOLDOWN_MS;
    },
    strikes: () => strikes,
    /** True from the call that starts an attempt until that attempt settles. */
    isAttempting: () => attempting,
  };
}
