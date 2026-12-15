/**
 * The decisions CaptureApp makes about model init, pure so they can be tested:
 * who may start an attempt, and what a model store answer means. A store failure
 * is a visible failed state with its reason; it is never answered with a download
 * from the Hugging Face hub (only `--no-model-store` asks for that, explicitly).
 *
 * Every init goes through the gate (init-gate.ts), which holds the retry bound.
 */
import { DeadlineError } from './deadlines';
import { LoadError } from './webgpu/failure-kind';
import type { FailurePhase } from './webgpu/failure-kind';
import type { LoadSpec } from './webgpu/loaders/types';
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
  /**
   * A loaded model that is no longer the selected one is released here. True
   * when it was, so the load below starts the selected model instead.
   */
  releaseIfStale?: () => boolean,
  /**
   * The loaded model is not the selected one and could not be released (a
   * recording or live session is running). It must not be reported ready: main
   * would file that claim against the new selection. It is reconciled when the
   * session ends (CaptureApp's reconcileStaleModel).
   */
  loadedIsStale?: () => boolean,
): void {
  // Before the init: a fresh user selection reopens the retry budget.
  gate.observeSelection(state);
  if (state.engine !== 'webgpu') return;
  if (orchestratorReady && releaseIfStale?.()) {
    void gate.init();
    return;
  }
  if (!orchestratorReady) void gate.init();
  else if (loadedIsStale?.()) return;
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

/** Why a loader cannot run the model, as opposed to the files being unavailable. */
const LOADER_CODES = new Set(['loader-unavailable', 'model-unavailable']);

function storeFailure(message: string, code?: string): LoadError {
  // A loader refusal is not the GPU's verdict (phase 'loader' is never capability
  // evidence); anything else is "we could not get the files" (transport).
  const phase: FailurePhase = code && LOADER_CODES.has(code) ? 'loader' : 'fetch';
  const error = new LoadError(message, phase);
  if (code) (error as any).code = code;
  return error;
}

/** The registry's spec when main sent one, else the older urls + filenames reply. */
function specFromReply(res: any, modelId: string | undefined, variant: string | undefined): LoadSpec | null {
  if (res.spec && typeof res.spec === 'object' && typeof res.spec.loader === 'string' && res.spec.urls) {
    return res.spec as LoadSpec;
  }
  if (res.urls && typeof res.urls === 'object') {
    return {
      modelId: modelId ?? '',
      loader: 'parakeet-js',
      ...(res.variant || variant ? { variant: res.variant || variant } : {}),
      urls: res.urls,
      ...(res.filenames ? { filenames: res.filenames } : {}),
      loaderOptions: {},
    };
  }
  return null;
}

/**
 * Ask main for the on-disk model and turn the answer into the spec the worker
 * loads from. A timeout is rethrown as a DeadlineError (the gate retries the
 * store; main may still be downloading). Every other failure THROWS a LoadError
 * carrying the reason, which CaptureApp reports as a visible failed state.
 *
 * Returns undefined only when `storeEnabled` is false: `--no-model-store`, the
 * explicit debug switch, which loads from the hub.
 */
export async function resolveLoadSpec(
  request: () => PromiseLike<any>,
  { storeEnabled = true, modelId, variant }: { storeEnabled?: boolean; modelId?: string; variant?: string } = {},
): Promise<LoadSpec | undefined> {
  if (!storeEnabled) {
    console.warn('CaptureApp: --no-model-store: loading from the hub (debug)');
    return undefined;
  }
  let res: any;
  try {
    res = await Promise.resolve().then(request);
  } catch (e) {
    // Silence is not "the store failed". Main may still be downloading, so a
    // retry joins main's single-flighted download.
    if (e instanceof DeadlineError) throw e;
    throw storeFailure(`local model store unavailable: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (res?.success) {
    const spec = specFromReply(res, modelId, variant);
    if (spec) return spec;
    throw storeFailure('local model store returned no model files');
  }
  if (res?.transient) {
    // Main hit one of its own deadlines. Carry its message, not a new one.
    const error = new DeadlineError('model:ensure', 0);
    error.message = `model:ensure: ${res.error}`;
    throw error;
  }
  throw storeFailure(res?.error ? String(res.error) : 'local model store unavailable (no answer from the app)', res?.code);
}
