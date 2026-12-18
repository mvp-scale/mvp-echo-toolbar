/**
 * capture-plan — decide how one recording will be captured and dispatched.
 *
 * Routing used to be decided twice, in two places, at two different times: the
 * capture MODE at record start from `orchestrator.isReady()`, and the
 * DESTINATION at stop from a config re-read. When those disagreed — a model
 * switch mid-recording, or an orchestrator that became ready in between — the
 * audio was captured for one engine and handed to another, and thrown away.
 *
 * The rule is not "never latch". Deriving again at stop is exactly what lost
 * the recording. It is: derive ONCE, here, at record start; freeze the result;
 * and use that frozen value when the recording ends. A recording is a unit of
 * work that carries its own routing. A switch mid-recording affects the next
 * recording, not the one in flight.
 *
 * Pure by construction — no React, no DOM, no Electron, no I/O — so the routing
 * rules can be tested directly instead of through a browser.
 *
 * Lives in the renderer and is ESM. It was briefly a CommonJS module under
 * app/stt/ with a hand-written .d.ts, which typechecked and unit-tested fine
 * but broke `vite build`: Rollup cannot see a named export off
 * `module.exports = {...}`. Only the bundler catches that, which is why
 * `npm run build` now belongs in the verification gate alongside typecheck and
 * tests.
 */

/**
 * The bundled CPU model, used as the universal fallback.
 *
 * Duplicated from engine-state.js rather than imported, because that module is
 * CommonJS (the main process requires it) and importing it here reintroduces
 * exactly the interop problem above. `test/capture-plan.test.mjs` asserts the
 * two constants stay equal, so the duplication cannot silently drift.
 */
export const FALLBACK_MODEL = 'local-fast';

export interface EngineStateRecord {
  rev: number;
  engine: 'webgpu' | 'local' | 'remote';
  modelId: string;
  status: 'ready' | 'loading' | 'downloading' | 'unusable' | 'unknown' | 'failed';
  /** Non-null only while status is 'failed'. */
  failure?: { kind: 'transport' | 'capability' | 'unknown'; phase?: string | null } | null;
  reason: string | null;
  gpu: 'usable' | 'unusable' | 'indeterminate';
  endpoint?: { url: string | null; verifiedAt: number | null };
  preferredModelId?: string | null;
  /** Bumped by main on each explicit user model switch. Absent means unchanged. */
  userSelectSeq?: number;
  /** Bytes in flight for `modelId`. Non-null only while status is 'downloading'. */
  progress?: { loaded: number; total: number; pct: number; at?: number } | null;
  /**
   * The user's two choices. `modelId` above is the RESIDENT model (the one GPU
   * slot). Absent (older record): both are `modelId`.
   */
  recordedModelId?: string;
  liveModelId?: string;
}

export type CaptureMode = 'recorded' | 'live';

/** The id namespace is the routing table; mirrors engineForModel in stt/engine-state.js (asserted by test). */
export function engineOf(modelId: string): EngineStateRecord['engine'] {
  if (modelId.startsWith('webgpu-')) return 'webgpu';
  if (modelId.startsWith('local-')) return 'local';
  return 'remote';
}

/** The model the user chose for this mode. */
export function choiceFor(state: EngineStateRecord, mode: CaptureMode): string {
  return (mode === 'live' ? state.liveModelId : state.recordedModelId) || state.modelId;
}

export interface CapturePlan {
  readonly engine: 'webgpu' | 'local' | 'remote';
  readonly modelId: string;
  readonly mode: 'raw-pcm' | 'webm';
  /** What the user actually chose — unchanged by a fallback. */
  readonly selectedModelId: string;
  /**
   * True when the chosen engine cannot serve this recording yet.
   *
   * The caller must NOT record. It must show `reason` and leave the selection
   * alone. Substituting a different engine here is the exact behaviour this
   * field exists to prevent.
   */
  readonly blocked: boolean;
  /** Why this recording cannot proceed, or null. Shown to the user. */
  readonly reason: string | null;
  /**
   * Whether being blocked is a FAILURE or just a WAIT.
   *
   * The caller flashed the tray's red `error` state for both, so pressing the
   * hotkey during a perfectly healthy download looked identical to a crash.
   * A wait is not an error and must not be dressed as one.
   */
  readonly blockedKind: 'error' | 'wait' | null;
  /** Blocked only because this GPU model is not the resident one: ask main to swap it in. */
  readonly swapTo?: string;
}

export function planCapture(
  state: EngineStateRecord,
  { orchestratorReady = false, mode = 'recorded' }: { orchestratorReady?: boolean; mode?: CaptureMode } = {},
): CapturePlan {
  const selectedModelId = choiceFor(state, mode);
  const engine = selectedModelId === state.modelId ? state.engine : engineOf(selectedModelId);

  // The WebGPU path needs its worker warm, because inference runs in the
  // renderer against raw PCM. If it is not warm, the recording does NOT happen.
  //
  // This used to silently transcribe on the CPU engine instead. That is the
  // automatic switching the maintainer ruled out, and it was the worst instance
  // of it: you selected GPU, the app reported GPU, and every word went through
  // a different engine while a 2.3GB download ran in the background. "You have
  // to wait and download the GPU, not automatically convert it and say GPU but
  // yet use CPU."
  //
  // Waiting is the honest behaviour. If the user wants the CPU engine, that is
  // one click, and it is their click to make.
  const resident = selectedModelId === state.modelId;
  if (engine === 'webgpu' && !(resident && orchestratorReady && state.status === 'ready')) {
    // One message used to cover all of these, and it said "ready shortly" —
    // true for a 20s warm start, a lie during a 90s download, and simply wrong
    // when the GPU cannot run at all. Each state now says what is actually
    // happening and what the user can do about it.
    const unusable = state.gpu === 'unusable';
    // Another model holds the GPU slot: this one has to be swapped in first.
    const swapTo = !resident && !unusable ? selectedModelId : undefined;
    const pct = state.progress?.pct;
    let reason: string;
    if (unusable) {
      reason = 'GPU unavailable — select the CPU engine in Settings to record';
    } else if (swapTo) {
      reason = 'Switching GPU model: not recording yet, press again shortly';
    } else if (state.status === 'failed') {
      const what = state.failure?.kind === 'transport' ? 'Could not get the GPU model' : 'GPU model failed to load';
      reason = `${what}. Press again in a few seconds to retry, or choose CPU in Settings.`;
    } else if (state.status === 'downloading') {
      reason = Number.isFinite(pct)
        ? `Downloading GPU model — ${pct}%. Press again when it is ready, or switch to CPU in Settings.`
        : 'Starting the GPU model download. Press again shortly, or switch to CPU in Settings.';
    } else {
      reason = 'GPU model still loading — it will be ready shortly';
    }

    return Object.freeze({
      engine,
      modelId: selectedModelId,
      mode: 'raw-pcm' as const,
      selectedModelId,
      blocked: true,
      reason,
      blockedKind: (unusable || (!swapTo && state.status === 'failed') ? 'error' : 'wait') as 'error' | 'wait',
      ...(swapTo ? { swapTo } : {}),
    });
  }

  return Object.freeze({
    engine,
    modelId: selectedModelId,
    // Raw PCM for every engine that runs here (GPU in this window, CPU fed by
    // PCM windows); only a server takes the recorder's webm.
    mode: (engine === 'remote' ? 'webm' : 'raw-pcm') as 'raw-pcm' | 'webm',
    selectedModelId,
    blocked: false,
    reason: null,
    blockedKind: null,
  });
}

export interface RetryRoute {
  /** The model the retry runs on. */
  readonly modelId: string;
  /** True when that is not the model the recording was planned for. */
  readonly rerouted: boolean;
  /** The model the recording was planned for. */
  readonly from: string;
}

/**
 * Where "Retry last recording" goes. A kept recording freezes its plan at record
 * start, which is right for a switch mid-recording but wrong for a retry minutes
 * later: after the user moved off a model that failed, retrying on it fails
 * again. While its model is still one of the two choices it stays there;
 * otherwise the retry runs on the Recorded choice when the audio can go there.
 *
 *   raw PCM              -> a CPU or GPU model (the loaded one, when it is the resident choice)
 *   webm                 -> a CPU or server model
 *
 * Audio the target cannot take (raw PCM for a server, webm for the GPU) keeps
 * its plan: it is never converted or silently moved.
 */
export function routeRetry(
  job: { plan: { modelId: string }; pcm?: unknown; webm?: unknown },
  state: Pick<EngineStateRecord, 'engine' | 'modelId' | 'recordedModelId' | 'liveModelId'> | null,
  loadedGpuModelId?: string | null,
): RetryRoute {
  const from = job.plan.modelId;
  const same: RetryRoute = { modelId: from, rerouted: false, from };
  if (!state || from === state.recordedModelId || from === state.liveModelId) return same;
  const want = state.recordedModelId || state.modelId;
  const kind = engineOf(want);
  let target: string | null = null;
  if (job.pcm) {
    if (kind === 'local') target = want;
    else if (kind === 'webgpu') target = want === state.modelId && loadedGpuModelId ? loadedGpuModelId : want;
  } else if (kind === 'local' || kind === 'remote') {
    target = want;
  }
  if (!target || target === from) return same;
  return { modelId: target, rerouted: true, from };
}
