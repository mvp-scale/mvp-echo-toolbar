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
import { createFp16Verdict } from './webgpu/fp16-verdict';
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

// ── webgpu:load {modelId, jobId}: main asks for EXACTLY this model ──

/** What main sends (`webgpu:load`). The reply is the existing model-ready / model-failed report. */
export interface LoadRequest {
  modelId: string;
  jobId?: string | number | null;
}

export interface LoadRequestDeps {
  /** The model that is loaded AND ready right now, or null. */
  loadedModelId: () => string | null;
  isLoading: () => boolean;
  /** Which model the load in flight is for (any caller), or null. */
  loadingModelId: () => string | null;
  /** A recording, its processing, or a live session is using the loaded model. */
  isBusy: () => boolean;
  /** Release the loaded model; also cancels a load in flight. */
  dispose: () => void;
  /** Reopen the failure budget: an explicit request is a fresh start. */
  resetBudget: () => void;
  /**
   * One real attempt for `modelId`. Rejects on failure. It reports its own ready,
   * failed and cancelled outcome to main (that is what the gate's attempt does too).
   */
  attempt: (modelId: string) => Promise<void>;
  /** Report what is loaded right now (ready, with its id). */
  reportReady: () => void;
  reportFailed: (modelId: string, failure: { kind: 'unknown'; phase: null; message: string; code: string }) => void;
  log?: (message: string) => void;
}

/** Wait (bounded) for a cancelled load to unwind: `loading` clears in its finally. */
async function untilNotLoading(isLoading: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && isLoading(); i++) await new Promise((r) => setTimeout(r, 0));
}

/**
 * Every webgpu:load ends in exactly one report for the id it names, or in none
 * when a later request superseded it. Never "ready" for another model, never a
 * late "ready" for a superseded id.
 *
 *   already loaded           -> ready at once
 *   another model in use     -> failed 'busy' (the controller retries); nothing is touched
 *   otherwise                -> release the loaded / in-flight one, load THIS one, report
 *
 * A request runs ONE attempt: no gate strikes, no backoff timer. A retry timer
 * firing later would answer for a request the controller has already given up on.
 */
export function createLoadRequests(deps: LoadRequestDeps) {
  const log = deps.log ?? (() => {});
  let latest = 0;
  let wanted: string | null = null;
  let running = 0;
  let lastStateModel: string | null = null;

  async function request(req: LoadRequest | null | undefined): Promise<void> {
    const modelId = req?.modelId;
    if (typeof modelId !== 'string' || !modelId) return;

    if (deps.loadedModelId() === modelId) {
      wanted = modelId;
      log(`load request for ${modelId}: already loaded`);
      deps.reportReady();
      return;
    }
    // Another model is serving a session: refuse rather than tear it down, and
    // say so, so the controller can ask again when it ends.
    if (deps.loadedModelId() !== null && deps.isBusy()) {
      log(`load request for ${modelId}: busy with ${deps.loadedModelId()}`);
      deps.reportFailed(modelId, { kind: 'unknown', phase: null, message: 'busy', code: 'busy' });
      return;
    }

    const mine = ++latest;
    wanted = modelId;
    running++;
    try {
      if (deps.isLoading() && deps.loadingModelId() === modelId) {
        // The load that is running is already this one: join it.
        await untilNotLoading(deps.isLoading);
        if (mine !== latest) return;
        if (deps.loadedModelId() === modelId) { deps.reportReady(); return; }
      } else if (deps.isLoading() || deps.loadedModelId() !== null) {
        log(`load request for ${modelId}: releasing ${deps.loadingModelId() ?? deps.loadedModelId()}`);
        deps.dispose();
        await untilNotLoading(deps.isLoading);
      }
      if (mine !== latest) return; // superseded while releasing
      deps.resetBudget();
      await deps.attempt(modelId);
    } catch (error: any) {
      // The attempt reported its own failure. A collision with another init is
      // the one thing it does not report.
      if (error?.name === 'AlreadyLoadingError' && mine === latest) {
        deps.reportFailed(modelId, { kind: 'unknown', phase: null, message: 'busy', code: 'busy' });
      }
    } finally {
      running--;
    }
  }

  return {
    request,
    /** A request is running: nothing else may start an init under it. */
    isActive: () => running > 0,
    /** The model the latest accepted request asked for; it is not "stale" meanwhile. */
    wanted: (): string | null => wanted,
    /**
     * Feed every engine:state record. Main still names the old model until the
     * proof passes, so the wanted id is kept while it does; a selection that
     * moves to some third model forgets it.
     */
    observeState(state: { modelId: string }): void {
      if (wanted && state.modelId !== wanted && lastStateModel !== null && state.modelId !== lastStateModel) {
        wanted = null;
      }
      lastStateModel = state.modelId;
    },
  };
}

/**
 * The fp16 verdict, one per model. "This machine cannot run THIS model's fp16
 * encoder" says nothing about another model: a failed experimental load must not
 * send the default model to the 2.4GB fp32 download. Machine-level facts (the
 * "fp16 has loaded here" marker) stay shared through the storage.
 */
export function createModelVerdicts(
  storage?: Parameters<typeof createFp16Verdict>[0],
) {
  const byModel = new Map<string, ReturnType<typeof createFp16Verdict>>();
  return {
    for(modelId: string | undefined | null): ReturnType<typeof createFp16Verdict> {
      const key = modelId || '';
      let verdict = byModel.get(key);
      if (!verdict) {
        verdict = storage ? createFp16Verdict(storage) : createFp16Verdict();
        byModel.set(key, verdict);
      }
      return verdict;
    },
  };
}
