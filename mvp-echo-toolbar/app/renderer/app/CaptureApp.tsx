import { useCallback, useEffect, useRef, useState } from 'react';
import {
  planCapture, routeRetry, choiceFor, engineOf, FALLBACK_MODEL,
  type CaptureMode, type CapturePlan, type EngineStateRecord,
} from './capture-plan';
import { transcribeLong, type DecodeBatch, type DecodeWindow, type RecordedLimits } from './recorded/long-transcribe';
import {
  trimSilence, collectRecording, runRecordingJob, createKeptRecording, createDeferredDispose,
  canRetry, shouldSalvage, emptyReason, type RecordingJob,
} from './recording-job';
import { createTrayFlasher } from './tray-flash';
import { createBoundedInit } from './init-gate';
import {
  initOnEngineState, initOnHotkey, resolveLoadSpec, releaseIfUnwanted, handleModelLost,
  createLoadRequests, createModelVerdicts, type LoadRequest,
} from './init-wiring';
import {
  baselineSignal, refusalSignal, retryRefusal, swapSignal, swapRefusedSignal, micErrorSignal,
  EVENT_SIGNALS, MIC_MUTED_WAITING, LIVE_SIGNALS, type Signal,
} from './state-signal';
import { useLiveTranscribe } from './live/use-live-transcribe';
import { describeFailure, errorForLog, type Failure } from './webgpu/failure-kind';
import { encoderQuantFor } from './webgpu/loaders/quant';
import {
  withDeadline, createActivitySignal,
  INIT_MAX_STRIKES, APP_VERSION_DEADLINE_MS, MODEL_ENSURE_SILENCE_MS,
  START_WATCHDOG_MS, CAPTURE_STOP_DEADLINE_MS, CONFIG_READ_AT_STOP_DEADLINE_MS, DeadlineError,
} from './deadlines';
import { ipcDeadlineMs, settleOrLate, CLIPBOARD_DEADLINE_MS } from './ipc-deadlines';
import { probeBackend, type BackendChoice } from './webgpu/backend-probe';
import { logTiming } from './timing';
import { AudioCapture, captureRecoveryOptedIn, resampleTo16k } from './audio/AudioCapture';
import { switchOn } from './switches';
import { playCompletionSound } from './audio/completion-sound';
import { playWarningSound } from './audio/warning-sound';
import { playStartSound } from './audio/start-sound';
import { playRefusedSound, playNothingHeardSound } from './audio/notice-sounds';
import { createCuePlayer } from './audio/cue-player';
import { InferenceOrchestrator, AlreadyLoadingError } from './webgpu/inference-orchestrator';
import { setDiagEnabled, isDiagEnabled, sendDiag, saveDiagAudio, ilog, decodeWav, shortHash } from './diag';
import { routeEngineWarnings } from './engine-warnings';

// ── Countdown timing constants ──
const MAX_RECORDING_S = 600;    // Server limit (10 min)
const COUNTDOWN_START_S = 540;  // Show countdown at 9 min (1 min warning)
const AUTO_STOP_S = 590;        // Auto-stop at 9:50 (10s buffer)
const RECORDED_LIMITS_DEADLINE_MS = 3_000;
/** One recorded window on the CPU path; a slow model still answers well inside this. */
const CPU_WINDOW_DEADLINE_MS = 120_000;

/**
 * CaptureApp - Hidden window component for audio capture
 * No visible DOM. All logic runs in useEffect.
 * Listens for global shortcut toggle, manages recording, plays ding, auto-copies.
 */
export default function CaptureApp() {
  const audioCapture = useRef(new AudioCapture());
  const isRecordingRef = useRef(false);
  const isProcessingRef = useRef(false);
  const isStartingRef = useRef(false); // guards the async start window (re-entrancy)
  const startGenRef = useRef(0);       // which start may still change this window's state
  const engineStateRef = useRef<EngineStateRecord | null>(null);
  /** Last state+detail sent to the tray, so an identical paint is dropped. */
  const trayPaintedRef = useRef<string>('');
  /** Routing frozen at record start; used verbatim at stop. */
  const capturePlanRef = useRef<CapturePlan | null>(null);
  const selectedLanguageRef = useRef('');
  const countdownIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const elapsedRef = useRef(0);
  const orchestratorRef = useRef<InferenceOrchestrator>(new InferenceOrchestrator());
  const rawPcmActiveRef = useRef(false); // tracks which recording mode was used
  const requestGenRef = useRef(0);       // generation counter — ignores stale/late transcription results
  const downloadActivityRef = useRef(createActivitySignal()); // rearms the model:ensure deadline
  const downloadedBytesRef = useRef<number | null>(null);
  const hotkeyAtRef = useRef(0);         // t_first_frame start mark
  const recCountRef = useRef(0);         // recording counter for diagnostics line numbering
  /** The model the init attempt in flight is for (a webgpu:load names one the record does not). */
  const attemptTargetRef = useRef<string | null>(null);
  /** The GPU model a press asked main to swap in, until it is ready or has failed. */
  const swappingRef = useRef<string | null>(null);

  /** The one way to the tray: nothing is pushed unless it would look different. */
  const pushTrayRef = useRef((tray: string, detail?: string, isBaseline = false) => {
    const painted = `${tray}|${detail ?? ''}|${isBaseline}`;
    if (painted === trayPaintedRef.current) return;
    trayPaintedRef.current = painted;
    (window as any).electronAPI?.updateTrayState(tray, detail, isBaseline);
  });

  /**
   * Tray changes with a guarded revert. Six unguarded copies of
   * setTimeout(() => updateTrayState("ready"), 3000) used to race each other,
   * so a revert from one recording cleared a newer recording's state. Keyed on
   * the same generation counter that already guards transcription results.
   *
   * It reverts to what the record says AT THAT MOMENT: loading, downloading and
   * failed are not 'ready'.
   */
  const trayFlashRef = useRef(createTrayFlasher({
    setState: (tray, detail, isBaseline) => pushTrayRef.current(tray, detail, isBaseline),
    baseline: () => baselineSignal(engineStateRef.current, initGate.pressCanRetry()),
    generation: () => requestGenRef.current,
  }));

  /** Back to normal, whatever normal currently is. */
  const paintBaselineRef = useRef(() => {
    trayFlashRef.current.cancel();
    const base = baselineSignal(engineStateRef.current, initGate.pressCanRetry());
    pushTrayRef.current(base.tray, base.detail, true);
  });

  const [playCue] = useState(() => createCuePlayer({
    live: { ms: 300, play: playStartSound },
    done: { ms: 500, play: playCompletionSound },
    countdown: { ms: 1200, play: () => playWarningSound() },
    warn: { ms: 1200, play: () => playWarningSound() },
    refused: { ms: 150, play: playRefusedSound },
    nothing: { ms: 360, play: playNothingHeardSound },
  }));

  /** Show and sound one entry of the state-signal mapping. */
  const signalRef = useRef((s: Signal) => {
    playCue(s.cue);
    if (s.flashMs) {
      trayFlashRef.current(s.tray, { detail: s.detail, afterMs: s.flashMs });
      return;
    }
    // A pending revert must not paint over what replaces the flash.
    trayFlashRef.current.cancel();
    pushTrayRef.current(s.tray, s.detail);
  });

  /**
   * Tell main what the orchestrator's readiness ACTUALLY is, right now.
   *
   * Always sends the observed value rather than a hardcoded `true`, so every
   * caller is safe to invoke on any path — success, failure, dispose. A claim
   * that can only ever be raised and never lowered is not a status, it is an
   * advertisement.
   */
  const reportReadiness = useCallback(() => {
    const ipc = (window as any).electron?.ipcRenderer;
    const orchestrator = orchestratorRef.current;
    const ready = orchestrator.isReady();
    // The model that is actually loaded, else the one selected: main files the
    // report against that id, not against whatever the selection says now.
    const modelId = orchestrator.getModelId() || engineStateRef.current?.modelId;
    ipc?.invoke('webgpu:model-ready', { ready, ...(modelId ? { modelId } : {}) });
  }, []);

  /**
   * Forward download progress UP to the record, the same way readiness goes up.
   *
   * The orchestrator has already aggregated across files and throttled to
   * whole-percent transitions, so this is at most ~101 messages per download.
   *
   * `modelId` is what the download is ABOUT, and it is read from the record
   * rather than assumed: main drops a tick whose model no longer matches the
   * selection, which is what makes switching engines mid-download safe.
   */
  const reportDownloadProgress = useCallback((progress: { loaded: number; total: number; pct: number }) => {
    const ipc = (window as any).electron?.ipcRenderer;
    // The model this load is for: a webgpu:load names one the record does not yet.
    const modelId = attemptTargetRef.current ?? engineStateRef.current?.modelId;
    if (!modelId) return;
    ipc?.invoke('webgpu:download-progress', { modelId, ...progress });
  }, []);

  /** Tell main a load failed, and why. Main owns what the record then says. */
  const reportFailed = useCallback((modelId: string | undefined, failure: Failure & { code?: string }) => {
    const ipc = (window as any).electron?.ipcRenderer;
    ipc?.invoke('webgpu:model-failed', { modelId, ...failure })?.catch?.(() => {});
  }, []);

  /** One fp16 verdict per model: a failed unproven model must not condemn fp16 for the default. */
  const [fp16Verdicts] = useState(() => createModelVerdicts());

  /**
   * One real init attempt. It is only ever run through initGate below, which
   * single-flights it and holds the retry bound. Every await in here must
   * settle, or the gate stays held and no later caller can init.
   */
  const attemptInit = useCallback(async (requested?: string) => {
    const api = (window as any).electronAPI;
    // Declared out here so the catch can record which variant failed.
    let encoderQuant: 'fp32' | 'fp16' = 'fp32';
    // What this attempt is ABOUT: the model main asked for (webgpu:load), else the
    // selected one. The selection may move while it runs.
    const modelId = requested ?? engineStateRef.current?.modelId;
    attemptTargetRef.current = modelId ?? null;
    // A retry is under way, so the record must stop saying 'failed'.
    if (!requested && engineStateRef.current?.status === 'failed') reportReadiness();
    try {
      // Which encoder this machine downloads is a CAPABILITY question, answered
      // here, on this machine, every launch — never a build-time constant.
      //
      //   shader-f16 present -> the fp16 encoder      1,182 MB, self-contained
      //   absent             -> the fp32 encoder + .data   2,362 MB
      //
      // fp16 also halves resident VRAM, which is what makes a 4GB card viable at
      // all. It is NOT assumed from having a GPU: plenty of adapters expose
      // WebGPU without shader-f16, and Electron 28 reported false on hardware
      // where Chrome reported true.
      const probed: BackendChoice = await probeBackend((navigator as any).gpu, {
        fp16Broken: fp16Verdicts.for(modelId).isBroken(),
      });
      const backend = probed.backend;
      encoderQuant = probed.encoderQuant;
      // Main prefetches only what this probe says the machine can run.
      (window as any).electron?.ipcRenderer
        ?.invoke('webgpu:backend', { backend, encoderQuant })?.catch?.(() => {});
      let appVersion: string | undefined;
      try {
        appVersion = await withDeadline<string | undefined>(api?.getAppVersion?.(), APP_VERSION_DEADLINE_MS, 'getAppVersion');
      } catch { /* cache versioning is best-effort */ }
      // Put the model on disk before touching the orchestrator, and get back the
      // spec the worker loads it from (main builds it from the registry row).
      // Returns instantly when the files are already there at the right size, so
      // there is one download per machine. The same path serves the wasm
      // fallback (a GPU choice on a machine with no WebGPU adapter).
      //
      // A failure here is NOT answered with a download from the Hugging Face hub:
      // it throws, the catch below reports the reason, and the record shows a
      // failed state. A timeout still fails the attempt so the gate retries the
      // store. Only `--no-model-store` (an explicit debug switch) skips the store.
      //
      // The URL shape is http://127.0.0.1:<port>/<token>/<file>, served by a
      // loopback server in main: Chromium refuses a cross-origin fetch from a
      // file:// document to a custom scheme, and loopback is on its short list.
      const ipc = (window as any).electron?.ipcRenderer;
      const spec = await resolveLoadSpec(() => withDeadline<any>(
        ipc?.invoke('model:ensure', encoderQuant, modelId),
        MODEL_ENSURE_SILENCE_MS, 'model:ensure', { activity: downloadActivityRef.current },
      ), { storeEnabled: api?.modelStoreEnabled === true, modelId, variant: encoderQuant });

      // main answers with the variant the row publishes; an fp32-only model on an
      // fp16 GPU loads fp32, and everything keyed on the quantisation follows it.
      if (spec) {
        const carried = encoderQuantFor(spec, encoderQuant);
        if (carried !== encoderQuant) {
          console.log(`CaptureApp: the model publishes ${carried} only - loading that, not ${encoderQuant}`);
          encoderQuant = carried;
        }
      }

      console.log(`CaptureApp: Initializing parakeet.js orchestrator (${backend}, encoder=${encoderQuant}, source=${spec ? 'disk' : 'hub'}, v=${appVersion ?? 'unknown'})...`);
      await orchestratorRef.current.initialize(backend, appVersion, encoderQuant, spec, reportDownloadProgress);
      // fp16 proved itself on this machine.
      fp16Verdicts.for(modelId).noteSuccess(encoderQuant);
      console.log('CaptureApp: WebGPU orchestrator ready');

      reportReadiness();
      // This variant now provably loads, so main may delete the others. Only
      // for a load from its store: a hub load replaces nothing on disk.
      if (backend === 'webgpu-hybrid') {
        (window as any).electron?.ipcRenderer
          ?.invoke('webgpu:model-loaded', {
            variant: encoderQuant,
            source: spec ? 'disk' : 'hub',
            ...(orchestratorRef.current.getModelId() || modelId ? { modelId: orchestratorRef.current.getModelId() || modelId } : {}),
          })
          ?.catch?.(() => {});
      }
      // A model main asked for is main's to keep or drop: the selection does not
      // name it until the proof has passed.
      if (!requested) releaseIfUnwanted(engineStateRef.current, () => deferredDispose.request());
    } catch (e) {
      // A duplicate/concurrent init request is not a model-load failure —
      // the gate does not count it as a strike.
      if (e instanceof AlreadyLoadingError) {
        console.log('CaptureApp: orchestrator init already in flight — ignoring duplicate request');
        throw e;
      }
      console.warn('CaptureApp: WebGPU orchestrator init failed:', errorForLog(e));
      const failure = describeFailure(e);
      console.warn(`CaptureApp: load failure kind=${failure.kind} phase=${failure.phase}`);
      // Only capability evidence, twice in a row, can condemn fp16. Nothing on
      // this path deletes or downloads anything.
      if (fp16Verdicts.for(modelId).noteFailure(encoderQuant, failure.kind)) {
        console.warn('CaptureApp: marking fp16 unusable for this model for this session — its next attempt will use fp32');
      }
      // RETRACT the readiness claim, on every path: a claim that can only be
      // raised is not a status. A cancelled load is not a failed one.
      if (failure.kind === 'cancelled') reportReadiness();
      else reportFailed(modelId, { ...failure, ...(typeof (e as any)?.code === 'string' ? { code: (e as any).code } : {}) });
      throw e; // the gate counts the strike and schedules any retry
    } finally {
      attemptTargetRef.current = null;
    }
  }, []);

  /**
   * SINGLE-FLIGHT with the retry bound inside, so all three call sites inherit
   * it: every `engine:state` broadcast, the init IPC from main, and the hotkey.
   */
  const [initGate] = useState(() => createBoundedInit({
    attempt: attemptInit,
    // A webgpu:load in flight owns the orchestrator: no other init starts under it.
    isBusy: () => orchestratorRef.current.isReady() || orchestratorRef.current.isLoading() || loadRequests.isActive(),
    shouldRetry: () => engineStateRef.current?.engine === 'webgpu',
    resetResourceBudget: () => orchestratorRef.current.resetFailures(),
    isNotAFailure: (e) => e instanceof AlreadyLoadingError,
    onAttempt: ({ n, trigger, strikes }) => logTiming('init_attempts', performance.now(), { n, trigger, strikes }),
    onGiveUp: () => console.warn(
      `CaptureApp: init failed ${INIT_MAX_STRIKES}x — automatic retries paused (hotkey, re-selecting the engine, or a cooldown reopens them)`,
    ),
  }));
  const initWebGpuOrchestrator = initGate.init;

  /**
   * `webgpu:load {modelId, jobId}` from main: load EXACTLY that model and answer
   * with the usual model-ready / model-failed report for that id. One attempt per
   * request (no gate strikes, no backoff timer that could answer later).
   */
  const [loadRequests] = useState(() => createLoadRequests({
    loadedModelId: () => orchestratorRef.current.getModelId(),
    isLoading: () => orchestratorRef.current.isLoading(),
    loadingModelId: () => attemptTargetRef.current,
    isBusy: () => isRecordingRef.current || isStartingRef.current || isProcessingRef.current || live.isBusy(),
    dispose: () => {
      orchestratorRef.current.dispose();
      reportReadiness();
    },
    resetBudget: () => { initGate.reset(); orchestratorRef.current.resetFailures(); },
    attempt: attemptInit,
    reportReady: reportReadiness,
    reportFailed: (modelId, failure) => reportFailed(modelId, failure),
    log: (message) => console.log(`CaptureApp: ${message}`),
  }));
  const onWebgpuLoad = (req: LoadRequest) => {
    console.log(`CaptureApp: Received webgpu:load model=${req?.modelId} job=${req?.jobId ?? '-'}`);
    void loadRequests.request(req);
  };

  /** The one failed recording held in memory for "Retry last recording". */
  const [keptRecording] = useState(() => createKeptRecording({
    onChange: (available) => {
      Promise.resolve((window as any).electronAPI?.setRetryAvailable?.(available)).catch(() => {});
    },
  }));

  /**
   * The loaded GPU model is not the selected one (the user switched between two
   * GPU models). Release it so the init that follows loads the selected one; an
   * orchestrator that stays ready would otherwise keep serving the old model.
   * Never under a recording or a load in flight. True when it released.
   */
  const releaseStaleModel = (state: EngineStateRecord | null): boolean => {
    const orchestrator = orchestratorRef.current;
    const loaded = orchestrator.getModelId();
    if (!state || state.engine !== 'webgpu' || !loaded || loaded === state.modelId || loaded === loadRequests.wanted()) return false;
    if (isRecordingRef.current || isStartingRef.current || isProcessingRef.current || live.isBusy() || orchestrator.isLoading()) return false;
    console.log('CaptureApp: the selected GPU model changed — releasing the loaded one');
    orchestrator.dispose();
    reportReadiness();
    return true;
  };

  /** The loaded GPU model is not the selected one (so it must not be reported ready). */
  const loadedModelIsStale = (state: EngineStateRecord | null): boolean => {
    const loaded = orchestratorRef.current.getModelId();
    return !!state && state.engine === 'webgpu' && !!loaded && loaded !== state.modelId && loaded !== loadRequests.wanted();
  };

  /**
   * Called wherever the app goes idle. A model switch that arrived during a
   * recording or live session could not release the old model then; do it now,
   * and load the selected one, or the old model would keep serving dictations
   * under the new label.
   */
  const reconcileStaleModel = () => {
    const state = engineStateRef.current;
    if (releaseStaleModel(state)) void initGate.init();
  };

  /** webgpu:dispose-orchestrator, held back until no recording is in flight. */
  const [deferredDispose] = useState(() => createDeferredDispose({
    isBusy: () => isRecordingRef.current || isStartingRef.current || isProcessingRef.current || live.isBusy(),
    isLoading: () => orchestratorRef.current.isLoading(),
    stillWantsGpu: () => engineStateRef.current?.engine === 'webgpu',
    dispose: () => {
      orchestratorRef.current.dispose();
      reportReadiness();
    },
  }));
  /** Every path that returns the app to idle: flush held-back work, then fix a stale model. */
  const idleChecks = () => {
    deferredDispose.flush();
    reconcileStaleModel();
  };

  /**
   * A press needs a GPU model that is not the resident one: ask main to swap.
   * Fire and forget, so a press never waits on it; nothing records later.
   */
  const swapTo = (modelId: string): void => {
    swappingRef.current = modelId;
    const api = (window as any).electronAPI;
    Promise.resolve(api?.activateModel?.(modelId)).then((r: any) => {
      // 'busy' is the ordinary case of a swap already under way: the press said so.
      if (r?.accepted !== false || r.code === 'busy') return;
      swappingRef.current = null;
      if (isRecordingRef.current || isStartingRef.current || isProcessingRef.current || live.isBusy()) return;
      signalRef.current(swapRefusedSignal(r.reason));
    }).catch((e) => console.warn('CaptureApp: model:activate failed:', errorForLog(e)));
  };

  /** What to say when the chosen model cannot record yet. */
  const refusal = (): Signal => {
    const state = engineStateRef.current;
    const swapping = !!state && swappingRef.current === state.modelId && state.gpu !== 'unusable'
      && (state.status === 'loading' || state.status === 'unknown');
    return swapping ? swapSignal() : refusalSignal(state, initGate.pressCanRetry());
  };

  /** A press lets the resident GPU model recover, but only when this press wants that model. */
  const kickInit = (mode: CaptureMode): void => {
    const state = engineStateRef.current;
    if (state && choiceFor(state, mode) !== state.modelId) return;
    initOnHotkey(initGate, state, orchestratorRef.current);
  };


  /**
   * Live transcribe (plan 3c): its own shortcut, its own state machine. It and a
   * dictation never run together: each refuses the other's press.
   */
  const live = useLiveTranscribe({
    audio: audioCapture.current,
    orchestrator: orchestratorRef.current,
    getState: () => engineStateRef.current,
    getLanguage: () => selectedLanguageRef.current,
    signal: (s) => signalRef.current(s),
    stopCue: () => playCue('done'),
    batch: {
      recording: () => isRecordingRef.current,
      starting: () => isStartingRef.current,
      processing: () => isProcessingRef.current,
    },
    kickInit: () => kickInit('live'),
    refusal: () => refusal(),
    swap: (modelId: string) => swapTo(modelId),
    kept: keptRecording,
    onIdle: () => idleChecks(),
    api: () => (window as any).electronAPI ?? {},
  });

  // Load saved config on mount.
  // If a WebGPU model was previously selected, auto-init the orchestrator —
  // the IndexedDB blob cache makes this near-instant and avoids the user
  // having to re-select the model after every restart.
  useEffect(() => {
    const ipc = (window as any).electron?.ipcRenderer;
    if (!ipc) return;

    // Initial sync of the authoritative record, then live updates. The renderer
    // no longer keeps its own idea of which model is selected — that copy could
    // sit 42 seconds stale and is what dispatched a CPU recording to the GPU
    // adapter.
    const applyEngineState = (state: EngineStateRecord | null) => {
      if (!state) return;
      engineStateRef.current = state;
      if (state.status === 'ready' || state.status === 'failed') swappingRef.current = null;
      loadRequests.observeState(state);
      // Bytes still moving, so model:ensure is not stalled.
      const loadedBytes = state.progress?.loaded ?? null;
      if (state.status === 'downloading' && loadedBytes !== downloadedBytesRef.current) {
        downloadActivityRef.current.ping();
      }
      downloadedBytesRef.current = loadedBytes;
      // Recording and processing stay owned by this window's own lifecycle, and
      // a flash is left to finish: its revert reads the record when it fires.
      // Main must not become a second writer, or a progress tick lands on top
      // of 'recording'.
      if (!isRecordingRef.current && !isProcessingRef.current && !isStartingRef.current
          && !live.isBusy() && !trayFlashRef.current.pending()) {
        const base = baselineSignal(state, initGate.pressCanRetry());
        pushTrayRef.current(base.tray, base.detail, true);
      }
      initOnEngineState(initGate, state, orchestratorRef.current.isReady(), reportReadiness, () => releaseStaleModel(state), () => loadedModelIsStale(state));
    };

    // preload's on() returns nothing, so the handler is held for removeListener
    // in cleanup rather than an unsubscribe closure.
    const onEngineState = (_e: unknown, state: EngineStateRecord) => applyEngineState(state);
    ipc.on?.('engine:state', onEngineState);

    const loadConfig = async () => {
      try {
        await settleOrLate<EngineStateRecord | null>(
          ipc.invoke('engine:get-state'), ipcDeadlineMs('engine:get-state'), 'engine:get-state',
          (state) => {
            // A late answer is older than anything broadcast since.
            const seen = engineStateRef.current;
            if (state && !(seen && state.rev < seen.rev)) applyEngineState(state);
          },
        );
        console.log(`CaptureApp: engine state, model=${engineStateRef.current?.modelId}`);
      } catch (e) {
        console.warn('CaptureApp: Failed to load engine state:', e);
      }
      try {
        await settleOrLate<any>(
          ipc.invoke('cloud:get-config'), ipcDeadlineMs('cloud:get-config'), 'cloud:get-config',
          (config) => { if (config?.language) selectedLanguageRef.current = config.language; },
        );
      } catch (e) {
        console.warn('CaptureApp: Failed to load config:', e);
      }

      // Apply mic readiness mode and idle duration from app-config (separate from cloud config).
      try {
        await settleOrLate<any>(
          ipc.invoke('app-config:get'), ipcDeadlineMs('app-config:get'), 'app-config:get',
          (appConfig) => {
            if (appConfig?.micReadinessMode) {
              audioCapture.current.setMicReleaseMode(appConfig.micReadinessMode);
              console.log(`CaptureApp: micReadinessMode=${appConfig.micReadinessMode}`);
            }
            if (typeof appConfig?.micIdleReleaseMs === 'number') {
              audioCapture.current.setIdleReleaseMs(appConfig.micIdleReleaseMs);
              console.log(`CaptureApp: micIdleReleaseMs=${appConfig.micIdleReleaseMs}`);
            }
          },
        );
      } catch (e) {
        console.warn('CaptureApp: Failed to load app-config:', e);
      }
    };

    // A loaded model that stops working must not leave the record saying ready.
    orchestratorRef.current.onLost = (reason: string) => {
      console.warn(`CaptureApp: GPU model lost (${reason})`);
      handleModelLost(initGate, {
        reportReadiness,
        reportFailed: (failure) => reportFailed(engineStateRef.current?.modelId, failure),
      }, engineStateRef.current);
    };

    loadConfig();

    return () => {
      ipc.removeListener?.('engine:state', onEngineState);
      initGate.cancelRetry();
      orchestratorRef.current.onLost = undefined;
      orchestratorRef.current.dispose();
    };
  }, [initWebGpuOrchestrator]);

  // Listen for WebGPU init request from main (triggered when user selects WebGPU model in settings)
  useEffect(() => {
    const api = (window as any).electronAPI;
    if (!api?.onWebgpuInitOrchestrator) return;

    // Main asks for one specific model. Preload's `onWebgpuLoad` when it has one;
    // else the raw channel (`ipcRenderer.on` is not allowlisted).
    let unsubLoad: unknown;
    let rawLoad: ((_e: unknown, req: LoadRequest) => void) | undefined;
    const loadIpc = (window as any).electron?.ipcRenderer;
    if (typeof api.onWebgpuLoad === 'function') {
      unsubLoad = api.onWebgpuLoad((req: LoadRequest) => onWebgpuLoad(req));
    } else if (loadIpc?.on) {
      rawLoad = (_e, req) => onWebgpuLoad(req);
      loadIpc.on('webgpu:load', rawLoad);
    }

    const unsub = api.onWebgpuInitOrchestrator(() => {
      console.log('CaptureApp: Received webgpu:init-orchestrator from main');
      releaseStaleModel(engineStateRef.current);
      initWebGpuOrchestrator();
    });

    // --replay=<file.wav>: push a saved recording through the real pipeline.
    // Deterministic regression testing -- same bytes, same model, so any change
    // in the transcript is the code and not how a sentence was read aloud.
    const unsubReplay = api.onReplayAudio?.((buf: ArrayBuffer) => {
      (async () => {
        try {
          const { pcm, sampleRate } = decodeWav(buf);
          console.log(`CaptureApp: REPLAY ${pcm.length} samples (${(pcm.length / sampleRate).toFixed(1)}s @ ${sampleRate}Hz)`);

          // The model finishes loading seconds after the engine reports ready,
          // so a replay fired at startup would otherwise arrive too early and
          // abort. Wait for it rather than making the caller time the launch.
          if (!orchestratorRef.current.isReady()) {
            console.log('CaptureApp: REPLAY waiting for the model to finish loading...');
            const deadline = Date.now() + 180000;
            while (!orchestratorRef.current.isReady() && Date.now() < deadline) {
              await new Promise((r) => setTimeout(r, 250));
            }
            if (!orchestratorRef.current.isReady()) {
              console.error('CaptureApp: REPLAY aborted — model never became ready');
              return;
            }
            console.log('CaptureApp: REPLAY model ready, transcribing');
          }
          const t0 = Date.now();
          const result = await orchestratorRef.current.transcribe(trimSilence(pcm), sampleRate);
          // No transcript in any log: the text goes to the popup, and a hash is
          // enough to tell whether two runs said the same thing.
          const text: string = result.text ?? '';
          const summary = `${text.length}ch hash=${shortHash(text)}`;
          ilog(`replay: ${text.length} chars in ${Date.now() - t0}ms`);
          sendDiag(`replay result=${summary}`);
          Promise.resolve(api.webgpuStoreTranscription?.({
            text, processingTime: result.processingTime, engine: 'webgpu (replay)',
            model: engineStateRef.current?.modelId, language: 'en',
          })).catch(() => {});
        } catch (e) {
          console.error('CaptureApp: REPLAY failed:', e);
        }
      })();
    });

    // Release the worker when the user switches to a non-GPU engine. Without
    // this the fully-loaded model (~2.5GB of sessions, GPU buffers and the
    // un-revoked model blob) stayed resident and idle for the whole session.
    // Never under a recording in flight, and never over a download in progress
    // (see createDeferredDispose).
    const unsubDispose = api.onWebgpuDisposeOrchestrator?.(() => {
      console.log('CaptureApp: Received webgpu:dispose-orchestrator from main');
      deferredDispose.request();
    });

    return () => {
      if (typeof unsub === 'function') unsub();
      if (typeof unsubLoad === 'function') unsubLoad();
      if (rawLoad) loadIpc?.removeListener?.('webgpu:load', rawLoad);
      if (typeof unsubDispose === 'function') unsubDispose();
      if (typeof unsubReplay === 'function') unsubReplay();
    };
  }, [initWebGpuOrchestrator]);

  useEffect(() => {
    const api = (window as any).electronAPI;
    if (!api) return;

    // Forward renderer console to main, but keep it QUIET by default: routine
    // console.log only fires when diagnostics are enabled (--diag). Errors and
    // warnings always go through. Per-recording detail goes to the dedicated
    // diagnostics file via sendDiag(), not the console.
    // Proves main's off switches reached this window: compare with main's line.
    const off: string[] | undefined = api.switchesOff;
    ilog(`CaptureApp: switches off in this window: ${off ? off.join(', ') || 'none' : 'unknown (preload sent no list)'}`);
    const ipc = (window as any).electron?.ipcRenderer;
    const origLog = console.log;
    const origError = console.error;
    const origWarn = console.warn;
    console.log = (...args: any[]) => {
      if (!isDiagEnabled()) return; // quiet unless diagnostics on
      origLog(...args);
      if (ipc) ipc.invoke('debug:renderer-log', args.map(String).join(' ')).catch(() => {});
    };
    console.warn = (...args: any[]) => {
      origWarn(...args);
      if (ipc) ipc.invoke('debug:renderer-log', 'WARN: ' + args.map(String).join(' ')).catch(() => {});
    };
    console.error = routeEngineWarnings((...args: any[]) => {
      origError(...args);
      if (ipc) ipc.invoke('debug:renderer-log', 'ERROR: ' + args.map(String).join(' ')).catch(() => {});
    }, console.warn);

    // Diagnostics wiring: learn whether deep capture is on (launch flag), and
    // stream async source/device events to the diagnostics file when it is.
    ipc?.invoke('diag:enabled').then((v: boolean) => setDiagEnabled(!!v)).catch(() => {});
    audioCapture.current.onTrackEvent = (kind: string) => sendDiag(`track-event: ${kind}`);
    // Authoritative "talk now" cue: fires only when the mic is CONFIRMED live
    // (real frames flowing + track unmuted), not on keypress. The on-press color
    // flip just means "press received"; THIS tone is the signal to start speaking,
    // so early speech no longer lands in the device's unmute/warm-up dead window.
    audioCapture.current.onCaptureReady = (latencyMs: number) => {
      if (live.handleReady(latencyMs)) return; // a live session owns this capture
      if (!isRecordingRef.current) return; // ignore a late fire after stop/reset
      signalRef.current(EVENT_SIGNALS.micLive); // the cue, and the live colour re-asserted
      ilog(`● live in ${latencyMs}ms`);
      sendDiag(`ready: keypress→live ${latencyMs}ms`);
    };
    audioCapture.current.onCaptureMuted = () => {
      if (!live.isBusy() && !isRecordingRef.current) return;
      signalRef.current(MIC_MUTED_WAITING);
    };
    audioCapture.current.onFirstFrame = (via) => {
      if (!isRecordingRef.current) return; // timing mark for dictation only
      logTiming('t_first_frame', performance.now() - hotkeyAtRef.current, { via });
    };
    audioCapture.current.recoveryEnabled = captureRecoveryOptedIn(localStorage);
    // A reloaded capture window holds nothing, whatever main last heard.
    Promise.resolve(api.setRetryAvailable?.(false)).catch(() => {});
    // After sleep the persistent audio graph may be dead. Rebuild it
    // at the NEXT start — never under a live recording.
    const unsubResume = api.onSystemResume?.((data: { reason?: string } | undefined) => {
      audioCapture.current.markEngineStale(`system ${data?.reason ?? 'resume'}`);
    });
    const onDeviceChange = () => sendDiag('devicechange — system device list changed');
    navigator.mediaDevices?.addEventListener?.('devicechange', onDeviceChange);

    console.log('CaptureApp: Setting up global shortcut listener');

    /** Clear countdown interval and notify popup */
    const clearCountdown = () => {
      if (countdownIntervalRef.current) {
        clearInterval(countdownIntervalRef.current);
        countdownIntervalRef.current = null;
      }
      elapsedRef.current = 0;
      // Tell popup to dismiss countdown
      api.sendCountdownUpdate({ active: false, remaining: 0, total: MAX_RECORDING_S });
    };

    /** Start the 1-second countdown interval */
    const startCountdownInterval = () => {
      elapsedRef.current = 0;
      countdownIntervalRef.current = setInterval(() => {
        if (!isRecordingRef.current) {
          clearCountdown();
          return;
        }

        elapsedRef.current += 1;
        const elapsed = elapsedRef.current;

        // At COUNTDOWN_START_S: play warning sound and begin sending countdown updates
        if (elapsed === COUNTDOWN_START_S) {
          signalRef.current(EVENT_SIGNALS.countdownWarning);
          console.log(`CaptureApp: Countdown started at ${elapsed}s`);
        }

        // Send countdown updates from COUNTDOWN_START_S onward
        if (elapsed >= COUNTDOWN_START_S) {
          const remaining = MAX_RECORDING_S - elapsed;
          // A refused or failed update is not an error here: the warning sound plays regardless.
          void Promise.resolve(api.sendCountdownUpdate({
            active: true,
            remaining,
            total: MAX_RECORDING_S,
          })).catch(() => {});
        }

        // At AUTO_STOP_S: auto-stop recording
        if (elapsed >= AUTO_STOP_S) {
          console.log(`CaptureApp: Auto-stopping at ${elapsed}s (limit: ${AUTO_STOP_S}s)`);
          performStop(api);
        }
      }, 1000);
    };

    /** Reset all state to known good — safety valve */
    const resetState = () => {
      console.log('CaptureApp: RESET — clearing all state');
      isRecordingRef.current = false;
      isProcessingRef.current = false;
      isStartingRef.current = false;
      startGenRef.current++; // an in-flight start is no longer ours
      rawPcmActiveRef.current = false;
      clearCountdown();
      audioCapture.current.cleanup();
      paintBaselineRef.current();
      idleChecks();
    };

    /** Say that the audio survived, and how to get it back. */
    const announceKept = (why: string) => {
      ilog(`⚠ ${why} — recording kept; use "Retry last recording" in the tray menu`);
    };

    /** Per-model window limits, from main's registry. No answer: transcribeLong's defaults. */
    const recordedLimits = async (modelId: string): Promise<RecordedLimits | null> => {
      try {
        const reply: any = await withDeadline(api.liveSupport?.(modelId), RECORDED_LIMITS_DEADLINE_MS, 'live:support');
        return reply?.recorded ?? null;
      } catch {
        return null;
      }
    };

    /**
     * One recorded transcription from raw PCM, for the GPU model in this window
     * or the CPU model in main. A window that fails fails the whole call: the
     * audio is then kept.
     */
    const transcribeRecorded = async (modelId: string, language: string, pcm: Float32Array, sampleRate: number) => {
      const started = performance.now();
      const pcm16k = sampleRate === 16000 ? pcm : await resampleTo16k(pcm, sampleRate);
      let seq = 0;
      // Copies: both the worker and the IPC call take the buffer they are given.
      const onCpu: DecodeWindow = async (samples) => {
        const reply: any = await withDeadline(
          api.liveTranscribeChunk(samples.slice().buffer, { model: modelId, language, seq: seq++ }),
          CPU_WINDOW_DEADLINE_MS, 'live:transcribe-chunk',
        );
        if (!reply?.success) throw new Error(String(reply?.error || 'The model could not transcribe this audio'));
        return { text: typeof reply.text === 'string' ? reply.text : '' };
      };
      const heard = (r: any) => ({
        text: r.text ?? '',
        words: Array.isArray(r.words)
          ? r.words.map((w: any) => ({ text: w.text ?? w.word, start_time: w.start_time ?? w.start, end_time: w.end_time ?? w.end }))
          : null,
      });
      const onGpu: DecodeWindow = async (samples, { words }) =>
        heard(await orchestratorRef.current.transcribe(samples.slice(), 16000, words ? { words: true } : undefined));
      // Used only where the model's limits say `batch`.
      const onGpuBatch: DecodeBatch = async (windows, { words }) =>
        (await orchestratorRef.current.transcribeBatch(windows, 16000, words ? { words: true } : undefined)).map(heard);
      const cpu = engineOf(modelId) === 'local';
      const { text } = await transcribeLong(
        pcm16k, await recordedLimits(modelId), cpu ? onCpu : onGpu, cpu ? undefined : onGpuBatch,
      );
      return { success: true, text, processingTime: Math.round(performance.now() - started) };
    };

    /**
     * Transcribe one recording and deliver it, or keep it. Shared by the stop
     * path and the tray's retry.
     */
    const deliver = async (
      electronAPI: any,
      job: RecordingJob & { capture?: any },
      isStale: () => boolean,
      startedAt: number,
    ) => {
      const onGpu = !!job.pcm && engineOf(job.plan.modelId) !== 'local';
      const path = onGpu ? 'webgpu' : 'engine';
      const outcome = await runRecordingJob(job, {
        kept: keptRecording,
        isStale,
        // A CPU job waits for no GPU. A GPU job needs ITS model in the slot.
        isOrchestratorReady: () => {
          if (!onGpu) return true;
          const loaded = orchestratorRef.current.getModelId();
          return orchestratorRef.current.isReady() && (!loaded || loaded === job.plan.modelId);
        },
        transcribePcm: (pcm, sampleRate) => transcribeRecorded(job.plan.modelId, job.language, pcm, sampleRate),
        processAudio: (audio, options) => electronAPI.processAudio(audio, options),
        // No answer is "not verified": no bell, and the audio stays held.
        copyToClipboard: (text) => withDeadline<{ success?: boolean } | undefined>(
          electronAPI.copyToClipboard(text), CLIPBOARD_DEADLINE_MS, 'copyToClipboard',
        ).catch((e) => {
          if (!(e instanceof DeadlineError)) throw e;
          return { success: false };
        }),
        // Safety timeout: the renderer is the authority. Invalidate this run and
        // HARD-CANCEL the in-flight worker (terminate) so it can't corrupt the
        // next transcription. The audio is already kept by now.
        onTimeout: (ms) => {
          console.error(`CaptureApp: SAFETY TIMEOUT — processing exceeded ${Math.round(ms / 1000)}s, aborting + resetting`);
          requestGenRef.current++; // supersede this run
          if (onGpu) {
            orchestratorRef.current.abort();
            reportReadiness(); // the model went with the worker
          }
          resetState();
          signalRef.current(EVENT_SIGNALS.timedOut);
          announceKept('processing timed out');
        },
      });

      if (outcome.status === 'stale') {
        console.warn('CaptureApp: stale transcription result ignored (run superseded)');
        return;
      }
      if (outcome.status === 'not-ready') {
        // The GPU worker went away during the recording.
        console.warn('CaptureApp: GPU model not loaded at stop — keeping the recording and reloading');
        signalRef.current(EVENT_SIGNALS.gpuGoneAtStop);
        announceKept('GPU model not loaded');
        // Not a real press, so with loss reload off this must not stand in for one.
        if (switchOn('gpuLossReload')) initOnHotkey(initGate, engineStateRef.current, orchestratorRef.current);
        return;
      }
      if (outcome.status === 'failed') {
        console.error('CaptureApp: Transcription failed:', outcome.reason);
        signalRef.current(EVENT_SIGNALS.transcriptionFailed);
        announceKept('transcription failed');
        return;
      }

      const result = outcome.result;
      const recordedSec = job.durationSec;
      const text: string = outcome.status === 'empty' ? '' : outcome.text;

      if (job.pcm) {
        console.log(`CaptureApp: Result: ${text.length} chars (${result.processingTime.toFixed(0)}ms)`);
        // ── Diagnostics fingerprint: one line per recording → diag file (--diag) ──
        const sampleRate = job.sampleRate ?? 16000;
        const { diag = {}, peak = 0, rms = 0 } = job.capture ?? {};
        sendDiag(
          `#${++recCountRef.current} dev=${diag.dev}·${diag.hash}${diag.chg ? ' CHG' : ''}` +
          ` gap=${diag.gapS}s age=${diag.ageS}s rate=${diag.rate} agc=${diag.agc} ns=${diag.ns} ec=${diag.ec}` +
          ` ready=${diag.ready} muted=${diag.muted} mutedMs=${job.mutedMs} ctx=${diag.ctx}/${diag.ctxRate} refs=${diag.refs ? 'ok' : 'LOST'} msgs=${diag.msgs}` +
          ` samples=${job.pcm.length}(${recordedSec.toFixed(1)}s) peak=${peak.toFixed(3)} rms=${rms.toFixed(4)}` +
          ` result=${text.trim() ? text.trim().length + 'ch' : 'EMPTY'} proc=${result.processingTime.toFixed(0)}ms`
        );
        // Persist the exact captured audio (full, pre-trim) for playback —
        // the filename flags the EMPTY ones so they're easy to find & listen to.
        saveDiagAudio(`rec-${String(recCountRef.current).padStart(3, '0')}-rms${rms.toFixed(4)}-${text.trim() ? 'ok' : 'EMPTY'}.wav`, job.pcm, sampleRate);
      }

      if (outcome.status === 'empty') {
        if (emptyReason(job.mutedMs, recordedSec) === 'muted') {
          // Not "you said nothing": the device was muted.
          signalRef.current(EVENT_SIGNALS.micMuted);
          ilog(`∅ mic was muted for ${(job.mutedMs / 1000).toFixed(1)}s of ${recordedSec.toFixed(1)}s — nothing transcribed`);
        } else {
          ilog(`∅ no speech · rec ${recordedSec.toFixed(1)}s`);
          // Its own cue: silence looked like success, and the next paste gave
          // the PREVIOUS clipboard. Nothing is written to it here.
          signalRef.current(EVENT_SIGNALS.nothingHeard);
        }
        return;
      }

      // Ring the completion bell ONLY when the clipboard write is verified — the
      // bell means "it's on your clipboard", not "done".
      const copied = outcome.status === 'delivered';
      logTiming('t_text', performance.now() - startedAt, { path, copied });
      if (copied) {
        signalRef.current(EVENT_SIGNALS.delivered);
        if (job.pcm) ilog(`✓ ${text.trim().length} chars · rec ${recordedSec.toFixed(1)}s · proc ${(result.processingTime / 1000).toFixed(1)}s · copied`);
      } else {
        console.error('CaptureApp: clipboard write NOT verified — no bell');
        signalRef.current(EVENT_SIGNALS.copyFailed); // transcribed but not copied
        ilog(`⚠ ${text.trim().length} chars · rec ${recordedSec.toFixed(1)}s · clipboard write FAILED`);
      }
      if (job.pcm) {
        // Store regardless so the popup has the text for manual copy. (The
        // webm path is stored by main.)
        electronAPI.webgpuStoreTranscription({
          text,
          processingTime: result.processingTime,
          engine: `${path === 'webgpu' ? 'webgpu' : 'local'} (${job.plan.modelId})`,
          model: job.plan.modelId,
          language: 'en',
        });
      }
    };

    /** Shared stop logic — used by both manual stop and auto-stop */
    const performStop = async (electronAPI: any, { holdOnly = false } = {}) => {
      if (!isRecordingRef.current) {
        console.log('CaptureApp: performStop called but not recording, resetting');
        resetState();
        return;
      }

      const stoppedAt = performance.now(); // t_text start (hotkey or auto-stop)
      const wasRawPcm = rawPcmActiveRef.current;
      console.log(`CaptureApp: Stopping recording (mode=${wasRawPcm ? 'raw-pcm' : 'webm'})`);
      isRecordingRef.current = false;
      isProcessingRef.current = true;
      clearCountdown();
      signalRef.current(EVENT_SIGNALS.processing);
      electronAPI.stopRecording('global-shortcut');

      // Claim this run. The 60s safety timeout below bumps the generation so any
      // result that resolves AFTER the timeout is recognized as stale and dropped
      // (instead of copying old text to the clipboard / flipping the tray on a
      // run the user has already given up on).
      const myGen = ++requestGenRef.current;
      const isStale = () => myGen !== requestGenRef.current;

      // Bounds the STOP itself. Once the audio is in hand, runRecordingJob takes
      // over with a limit scaled to its length.
      const safetyTimeout = setTimeout(() => {
        console.error(`CaptureApp: SAFETY TIMEOUT — stopping the capture exceeded ${CAPTURE_STOP_DEADLINE_MS / 1000}s, resetting`);
        requestGenRef.current++; // supersede this run
        resetState();
        signalRef.current(EVENT_SIGNALS.stopTimedOut);
      }, CAPTURE_STOP_DEADLINE_MS);

      try {
        if (wasRawPcm) {
          console.log('CaptureApp: Stopping raw PCM capture...');
          // Re-read mic-readiness at stop time so a Settings change applies
          // without an app restart (the warm/release decision is made here).
          try {
            const cfgIpc = (window as any).electron?.ipcRenderer;
            // Bounded tightly: the mic is still recording, and the stop valve
            // would discard the audio if this never answered.
            const ac = cfgIpc ? await withDeadline<any>(
              cfgIpc.invoke('app-config:get'), CONFIG_READ_AT_STOP_DEADLINE_MS, 'app-config:get',
            ) : null;
            if (ac?.micReadinessMode) audioCapture.current.setMicReleaseMode(ac.micReadinessMode);
            if (typeof ac?.micIdleReleaseMs === 'number') audioCapture.current.setIdleReleaseMs(ac.micIdleReleaseMs);
          } catch { /* ok */ }
        }

        // Dispatch under the plan this recording STARTED with — both which stop
        // to call and where the audio goes. Re-deciding either one here is what
        // lost recordings when the engine changed (or the GPU dropped) mid-way.
        // NOTE: no pre-transcribe RMS/peak discard. AutoGain (on) keeps the
        // captured level in range, so we transcribe every recording rather than
        // throwing away quiet-but-valid audio.
        const job = await collectRecording({
          wasRawPcm,
          plan: capturePlanRef.current ?? { modelId: FALLBACK_MODEL },
          language: selectedLanguageRef.current,
          elapsedSec: (stoppedAt - hotkeyAtRef.current) / 1000,
          stopRaw: () => audioCapture.current.stopRawRecording(),
          stopWebm: () => audioCapture.current.stopRecording(),
          webmMutedMs: () => audioCapture.current.lastMutedMs,
        });
        clearTimeout(safetyTimeout);

        if (isStale()) {
          if (job) {
            keptRecording.keep(job);
            signalRef.current(EVENT_SIGNALS.timedOut);
            announceKept('stop took too long');
          }
          return;
        }
        if (!job) {
          console.warn('CaptureApp: Empty audio');
          ilog('∅ no audio captured');
          signalRef.current(EVENT_SIGNALS.noAudio);
          return;
        }
        if (holdOnly) {
          keptRecording.keep(job);
          signalRef.current(EVENT_SIGNALS.micHeld);
          announceKept('microphone disconnected');
          return;
        }
        console.log(`CaptureApp: Sending to engine (model=${job.plan.modelId}, planned at record start)`);
        await deliver(electronAPI, job, isStale, stoppedAt);
      } catch (error: any) {
        console.error('CaptureApp: performStop error:', error);
        // A worker aborted by the safety timeout rejects later at its own 120s
        // timeout — by then this run is stale and may have been replaced by a
        // newer recording, so don't stomp its tray state.
        // Anything past collecting the audio reports its own outcome, so this
        // is the stop itself failing.
        if (!isStale()) {
          signalRef.current(EVENT_SIGNALS.stopTimedOut);
        }
      } finally {
        clearTimeout(safetyTimeout);
        // Only clear the flags if THIS run is still the current one. If a
        // timeout already superseded us (and possibly a new recording started),
        // leave the newer run's flags alone.
        if (!isStale()) {
          isProcessingRef.current = false;
          rawPcmActiveRef.current = false;
          idleChecks();
        }
        console.log('CaptureApp: performStop complete, state=ready');
      }
    };

    /** The tray's "Retry last recording": only ever on the user's request. */
    const retryLast = async () => {
      const job = keptRecording.get();
      if (!job) {
        console.warn('CaptureApp: retry requested but no recording is held');
        Promise.resolve(api.setRetryAvailable?.(false)).catch(() => {});
        return;
      }
      if (live.isBusy() || !canRetry({ recording: isRecordingRef.current, starting: isStartingRef.current, processing: isProcessingRef.current })) {
        console.warn('CaptureApp: retry ignored — a recording is in progress');
        return;
      }
      // Retry on the model now in use, not the one this was recorded for: that one
      // may be what failed (R4). The held recording is re-planned, so a failed
      // retry keeps it for the same place.
      const route = routeRetry(job, engineStateRef.current, orchestratorRef.current.getModelId());
      if (job.pcm && engineOf(route.modelId) !== 'local') {
        const state = engineStateRef.current;
        // Still one of the choices, but the other one holds the GPU: swap it back.
        if (state && route.modelId !== state.modelId
            && (route.modelId === state.recordedModelId || route.modelId === state.liveModelId)) {
          swapTo(route.modelId);
          signalRef.current(swapSignal());
          return;
        }
        // A GPU recording needs the GPU model. Load it only if the GPU is still
        // the selection (initOnHotkey checks); the audio stays held meanwhile.
        if (!orchestratorRef.current.isReady()) {
          console.warn('CaptureApp: retry needs the GPU model, which is not loaded');
          initOnHotkey(initGate, engineStateRef.current, orchestratorRef.current);
          signalRef.current(retryRefusal(
            engineStateRef.current, initGate.isAttempting() || orchestratorRef.current.isLoading(),
            initGate.pressCanRetry(),
          ));
          return;
        }
      }
      let retryJob = job;
      if (route.rerouted) {
        console.warn(`CaptureApp: retry rerouted from ${route.from} to ${route.modelId} (the model now in use)`);
        ilog(`↻ retry rerouted: ${route.from} → ${route.modelId}`);
        retryJob = { ...job, plan: { ...job.plan, modelId: route.modelId } };
        keptRecording.replace(retryJob);
      }
      const myGen = ++requestGenRef.current;
      const isStale = () => myGen !== requestGenRef.current;
      isProcessingRef.current = true;
      signalRef.current(EVENT_SIGNALS.processing);
      ilog('↻ retrying the last recording');
      try {
        await deliver(api, retryJob, isStale, performance.now());
      } catch (error: any) {
        console.error('CaptureApp: retry failed:', error);
        if (!isStale()) signalRef.current(EVENT_SIGNALS.transcriptionFailed);
      } finally {
        if (!isStale()) {
          isProcessingRef.current = false;
          idleChecks();
        }
      }
    };
    const unsubRetry = api.onRetryLastRecording?.(() => { retryLast(); });

    // The mic we are recording FROM died (unplugged/disabled). Say so loudly —
    // a silently truncated transcription looks identical to "you said nothing".
    // With enough audio already captured, transcribe it; otherwise abort.
    audioCapture.current.onCaptureLost = (reason: string) => {
      if (live.handleLost(reason)) return;
      if (!isRecordingRef.current) return;
      const seconds = audioCapture.current.capturedSeconds();
      console.error(`CaptureApp: capture lost mid-recording (${reason}) after ${seconds.toFixed(1)}s`);
      sendDiag(`capture-lost: ${reason} after ${seconds.toFixed(1)}s`);
      if (!isStartingRef.current && shouldSalvage(seconds)) {
        if (!switchOn('micSalvage')) {
          // Stopped and held: no transcription, no clipboard write, nothing lost.
          performStop(api, { holdOnly: true });
          return;
        }
        ilog(`⚠ recording ended early (mic disconnected) — transcribing the ${seconds.toFixed(0)}s captured`);
        performStop(api);
        // After the stop has painted 'processing', so the reason stays visible.
        signalRef.current(EVENT_SIGNALS.micSalvaged);
        return;
      }
      requestGenRef.current++; // supersede this run so a late result can't land
      ilog('✗ microphone disconnected — recording lost');
      resetState();
      signalRef.current(EVENT_SIGNALS.micLost);
    };

    // Only with stall recovery opted in. The start produced no audio frames at all: there is nothing to keep and
    // "talk now" was never cued. The engine is rebuilt (bounded) at the next
    // press; this press is not retried.
    audioCapture.current.onCaptureStalled = () => {
      if (live.handleStalled()) return;
      if (!isRecordingRef.current) return;
      isRecordingRef.current = false;
      rawPcmActiveRef.current = false;
      clearCountdown();
      audioCapture.current.abortRawRecording();
      api.stopRecording('capture-stalled');
      ilog('✗ microphone delivered no audio — press the hotkey again');
      signalRef.current(EVENT_SIGNALS.micSilent);
      idleChecks();
    };

    const unsubscribe = api.onGlobalShortcutToggle(() => {
      const pressedAt = performance.now();
      console.log('CaptureApp: Global shortcut toggle received');

      // A live session owns the microphone: a dictation press is refused, and
      // the session carries on.
      if (live.isBusy()) {
        console.log('CaptureApp: Ignoring shortcut — live transcribe is running');
        signalRef.current(LIVE_SIGNALS.busyLive);
        return;
      }

      // Ignore presses while processing OR while a start is still in flight.
      // The start guard is the fix for the re-entrancy race: a second press
      // landing after the 500ms main-process debounce but before the async
      // getUserMedia/worklet setup resolves would otherwise be read as a "stop"
      // of a recording that never finished starting — producing an empty
      // transcription and orphaning a live mic stream + AudioContext.
      if (isProcessingRef.current || isStartingRef.current) {
        console.log('CaptureApp: Ignoring shortcut — busy (processing or start in flight)');
        // A dropped press must not be silent: the user would talk into nothing.
        signalRef.current(isProcessingRef.current ? EVENT_SIGNALS.busyProcessing : EVENT_SIGNALS.busyStarting);
        return;
      }

      const currentlyRecording = isRecordingRef.current;

      if (currentlyRecording) {
        // ── Stop Recording (manual) ──
        performStop(api);
      } else {
        // Recovery of a failed or unloaded GPU model, without blocking the press.
        // The gate bounds this: refused within 15s of a failure; once out of
        // strikes, each press after that gap gets exactly one attempt.
        kickInit('recorded');

        // Decide routing ONCE, here, and freeze it. Everything downstream reads
        // this plan rather than re-deriving — re-deriving at stop is exactly what
        // dispatched a CPU recording into the WebGPU adapter and lost the audio.
        // A loaded model the record no longer names does not count as ready.
        const plan = planCapture(
          engineStateRef.current ?? { engine: 'local', modelId: FALLBACK_MODEL } as EngineStateRecord,
          { orchestratorReady: orchestratorRef.current.isReady() && !loadedModelIsStale(engineStateRef.current) },
        );
        // The chosen engine is not ready. Do NOT record on a different one.
        // Say so and stop — the selection is the user's and stays untouched.
        // Nothing has been opened or announced yet, so nothing can be lost.
        if (plan.blocked) {
          console.warn(`CaptureApp: not recording — ${plan.reason}`);
          if (plan.swapTo) {
            swapTo(plan.swapTo);
            signalRef.current(swapSignal());
          } else {
            // Says why, in the tooltip and with a cue. A wait is not an error and
            // keeps the busy icon; a failure or an unusable GPU gets the red one.
            signalRef.current(refusal());
          }
          return;
        }

        // ── Start Recording ──
        hotkeyAtRef.current = pressedAt;
        console.log('CaptureApp: Starting recording');
        isStartingRef.current = true; // in-flight guard ON (cleared in .finally below)
        isRecordingRef.current = true;
        signalRef.current(EVENT_SIGNALS.recording);
        api.startRecording('global-shortcut');

        // Start countdown interval
        startCountdownInterval();

        capturePlanRef.current = plan;
        const useRawPcm = plan.mode === 'raw-pcm';
        rawPcmActiveRef.current = useRawPcm;
        console.log(`CaptureApp: Recording mode=${plan.mode}, engine=${plan.engine}, model=${plan.modelId}`);
        const startGen = ++startGenRef.current;
        // After a reset, this start's outcome must not touch a newer recording.
        const superseded = () => startGen !== startGenRef.current;
        const startFn = useRawPcm
          ? audioCapture.current.startRawRecording()
          : audioCapture.current.startRecording();

        // Start watchdog: if the start never settles (e.g. getUserMedia hangs on
        // a flaky audio device after long idle), force a reset so the in-flight
        // guard can't permanently wedge the toggle. 25s tolerates a slow cold
        // start (permission prompt / device wake) without stomping a real one.
        const startWatchdog = setTimeout(() => {
          if (isStartingRef.current && !superseded()) {
            console.error(`CaptureApp: START WATCHDOG — start did not complete in ${START_WATCHDOG_MS / 1000}s, forcing reset`);
            resetState();
            signalRef.current(EVENT_SIGNALS.startTimedOut);
          }
        }, START_WATCHDOG_MS);

        startFn
          .catch((error: Error) => {
            console.error('CaptureApp: Start recording failed:', error);
            if (superseded()) return;
            isRecordingRef.current = false;
            rawPcmActiveRef.current = false;
            clearCountdown();
            audioCapture.current.cleanup(); // tear down any half-opened stream/context
            signalRef.current(micErrorSignal(error));
          })
          .finally(() => {
            // Clear the guard + watchdog whether start succeeded or failed — no lockout.
            clearTimeout(startWatchdog);
            if (superseded()) return; // the reset already released everything
            isStartingRef.current = false;
            // Takes down "still starting: press ignored" without waiting for
            // the ready cue. Silent, and a no-op if unchanged.
            if (isRecordingRef.current) signalRef.current(EVENT_SIGNALS.recording);
            // If a watchdog/reset fired while the mic was still opening, the
            // just-acquired stream is now orphaned (isRecording was cleared) —
            // tear it down so it can't leak a live mic.
            if (!isRecordingRef.current) {
              audioCapture.current.cleanup();
              idleChecks();
            }
          });
      }
    });

    // Cleanup on unmount
    return () => {
      // Restore original console.* so a reload/remount can't stack wrappers
      // (each stacked wrapper multiplies the IPC log forwarding).
      console.log = origLog;
      console.error = origError;
      console.warn = origWarn;
      navigator.mediaDevices?.removeEventListener?.('devicechange', onDeviceChange);
      audioCapture.current.onTrackEvent = undefined;
      audioCapture.current.onFirstFrame = undefined;
      audioCapture.current.onCaptureMuted = undefined;
      audioCapture.current.onCaptureLost = undefined;
      audioCapture.current.onCaptureStalled = undefined;
      if (typeof unsubResume === 'function') unsubResume();
      if (typeof unsubRetry === 'function') unsubRetry();
      keptRecording.clear();
      if (typeof unsubscribe === 'function') {
        unsubscribe();
      }
      if (countdownIntervalRef.current) {
        clearInterval(countdownIntervalRef.current);
      }
      audioCapture.current.dispose();
    };
  }, []);

  // Cleanup on window unload
  useEffect(() => {
    const handleBeforeUnload = () => {
      if (countdownIntervalRef.current) {
        clearInterval(countdownIntervalRef.current);
      }
      keptRecording.clear();
      audioCapture.current.dispose();
    };
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => window.removeEventListener('beforeunload', handleBeforeUnload);
  }, []);

  // No visible UI - this is a hidden window
  return null;
}
