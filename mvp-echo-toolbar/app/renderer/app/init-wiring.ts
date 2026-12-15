/**
 * The decisions CaptureApp makes about model init, pure so they can be tested:
 * who may start an attempt, and when a model store failure means "use the hub".
 *
 * Every init goes through the gate (init-gate.ts), which holds the retry bound.
 */
import { DeadlineError } from './deadlines';
import { switchOn } from './switches';
import type { EngineStateRecord } from './capture-plan';
import type { createBoundedInit } from './init-gate';

type InitGate = ReturnType<typeof createBoundedInit>;

/** Every engine:state record, whether broadcast or fetched at mount. */
export function initOnEngineState(
  gate: Pick<InitGate, 'observeSelection' | 'init'>,
  state: EngineStateRecord,
  orchestratorReady: boolean,
  reportReady?: () => void,
): void {
  // Before the init: a fresh user selection reopens the retry budget.
  gate.observeSelection(state);
  if (state.engine !== 'webgpu') return;
  if (!orchestratorReady) void gate.init();
  // The record forgets readiness on a selection change. A model that is still
  // loaded sends no new report by itself, and the hotkey would stay blocked.
  // (Main ignores a repeat, so this cannot loop.)
  else if (state.status !== 'ready') reportReady?.();
}

/** A load that finished after the user left the GPU must not stay resident (CW-10). */
export function releaseIfUnwanted(state: { engine: string } | null, release: () => void): void {
  if (state && state.engine !== 'webgpu') release();
}

/** The loaded model was lost: tell main, and reload within the gate's bound. */
export function handleModelLost(
  gate: Pick<InitGate, 'noteLost' | 'init'>,
  effects: {
    reportReadiness: () => void;
    reportFailed: (failure: { kind: 'unknown'; phase: 'device'; message: string }) => void;
  },
  state: { engine: string } | null,
): void {
  if (state?.engine !== 'webgpu') {
    effects.reportReadiness();
  } else if (gate.noteLost()) {
    effects.reportReadiness();
    void gate.init();
  } else {
    const message = switchOn('gpuLossReload') ? 'GPU model lost repeatedly' : 'GPU model lost; automatic reload is off';
    effects.reportFailed({ kind: 'unknown', phase: 'device', message });
  }
}

/** A hotkey press while the GPU model is neither ready nor loading. */
export function initOnHotkey(
  gate: Pick<InitGate, 'userRetry'>,
  state: EngineStateRecord | null,
  orchestrator: { isReady(): boolean; isLoading(): boolean },
): void {
  if (state?.engine === 'webgpu' && !orchestrator.isReady() && !orchestrator.isLoading()) {
    void gate.userRetry();
  }
}

/**
 * Ask main for the on-disk model. Undefined means "fetch from the hub instead";
 * a throw fails this attempt, so the gate retries the model store.
 */
export async function resolveStoreUrls(
  request: () => PromiseLike<any>,
): Promise<Record<string, any> | undefined> {
  const res: any = await Promise.resolve().then(request).catch((e) => {
    // Silence is not "the store failed". Main may still be downloading, so
    // falling back to the hub would fetch the same model twice. Fail this
    // attempt; a retry joins main's single-flighted download.
    if (e instanceof DeadlineError) throw e;
    return null;
  });
  // filenames rides along with the urls; fp32 cannot attach its weights without it.
  if (res?.success) return { ...res.urls, filenames: res.filenames };
  if (res?.transient) {
    // Main hit one of its own deadlines. Carry its message, not a new one.
    const error = new DeadlineError('model:ensure', 0);
    error.message = `model:ensure: ${res.error}`;
    throw error;
  }
  console.warn('CaptureApp: local model store unavailable, falling back to hub:', res?.error ?? 'no IPC');
  return undefined;
}
