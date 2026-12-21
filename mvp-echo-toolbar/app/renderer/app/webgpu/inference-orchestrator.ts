/**
 * InferenceOrchestrator — Manages the parakeet.js Web Worker lifecycle.
 *
 * Provides a clean async API for CaptureApp:
 *   1. initialize(backend, appVersion, encoderQuant, spec, onProgress) — prep cache, spin up worker, load model, warmup
 *   2. transcribe(pcm, sampleRate) — run inference on raw PCM audio
 *   3. dispose() — tear down worker
 */

import { prepareModelCache, commitModelCache } from './model-cache';
import { withDeadline, CACHE_PREP_DEADLINE_MS, INIT_MAX_STRIKES, INIT_STRIKE_COOLDOWN_MS } from '../deadlines';
import { switchOn } from '../switches';
import { logTiming } from '../timing';
import { createProgressAggregator, type AggregateProgress } from './download-progress';
import { LoadError, errorForLog, redactUrls } from './failure-kind';
import type { LoadSpec } from './loaders';
import { bridgeFromWindow, EngineSlot, gatedLoad } from './gpu-gate';

export interface TranscriptionResult {
  text: string;
  processingTime: number;
  confidence?: number;
  metrics?: Record<string, number>;
  /** Only when the caller asked for `{words:true}` and the model has timestamps. */
  words?: Array<Record<string, unknown>>;
}

/**
 * Thrown when initialize() is called while another init is already in flight.
 *
 * This is a real, reachable race (the mount-time auto-init vs. the
 * `webgpu:init-orchestrator` IPC), NOT an init failure — callers must be able
 * to tell it apart so it isn't counted toward the re-init strike limit.
 */
export class AlreadyLoadingError extends Error {
  constructor() {
    super('Already loading');
    this.name = 'AlreadyLoadingError';
  }
}

function isLoadSpec(value: unknown): value is LoadSpec {
  return !!value && typeof value === 'object' && typeof (value as LoadSpec).loader === 'string';
}

/** Creates the inference worker. Injectable so tests can supply a fake. */
export type WorkerFactory = () => Worker;

/**
 * Timeouts or device-loss failures in a row before a "ready" worker is given up
 * on. An error reply about one input does not count.
 */
export const MAX_TRANSCRIBE_ERRORS = 2;

export class InferenceOrchestrator {
  /**
   * A loaded model stopped being usable (device lost, worker died or keeps
   * failing). Not called for dispose() or abort(), nor for a load that fails:
   * those callers already know.
   */
  onLost?: (reason: string) => void;
  private transcribeErrors = 0;

  /** Consecutive init failures tolerated before refusing further attempts. */
  static readonly MAX_CONSECUTIVE_FAILURES = INIT_MAX_STRIKES;

  private worker: Worker | null = null;
  private modelReady = false;
  /** The GPU slot this orchestrator holds (gpu-gate.ts); released on every teardown path. */
  private readonly gpuSlot = new EngineSlot();
  private gpuHeld: string | null = null;
  /** The registry id of the loaded model (from the spec), or null. */
  private loadedModelId: string | null = null;
  private loading = false;
  private readonly createWorker: WorkerFactory;

  /**
   * The single in-flight worker request, if any. Held so teardown can settle
   * it: terminate() makes a reply impossible, so an unsettled promise would
   * otherwise hang until its timeout (15 minutes for init).
   */
  private pending: { reject: (err: Error) => void } | null = null;

  /**
   * Bumped by every teardown. initialize() captures it and re-checks after each
   * await, so a dispose()/abort() arriving during the pre-worker phase (while
   * prepareModelCache() is running, when there is no worker or pending request
   * to cancel) still stops the init instead of silently completing.
   */
  private teardownEpoch = 0;

  /**
   * Where download ticks go for the init currently in flight, or null.
   *
   * Set by initialize() and cleared when it settles, so a tick from a
   * superseded worker cannot report against a newer download. The aggregator
   * behind it is created per init — otherwise a second download would inherit
   * the first's file map and open at 100%.
   */
  private progressSink: ((tick: { file: string; loaded: number; total: number }) => void) | null = null;

  /**
   * How long init may go with NO progress before it is declared hung.
   *
   * Deliberately a STALL window, not a total budget — see sendMessage().
   * Injectable so the rule can be tested without waiting three minutes.
   */
  private readonly initStallMs: number;

  /**
   * Consecutive failed inits. Reset by a success.
   *
   * The bound lives HERE, not only in the caller. Observed on Windows: 61
   * attempts in 50 seconds, because a failed init reports readiness=false, main
   * folds that into the record, the rev bump broadcasts, and the renderer's
   * state handler re-inits on `engine === 'webgpu' && !isReady()`. The failure
   * fed the retry that produced it. CaptureApp's 3-strike guard existed but only
   * covered the hotkey path, so the loop ran around it — which is the argument
   * for the resource refusing re-entry rather than every caller remembering to.
   */
  private consecutiveFailures = 0;
  private lastFailureAt = 0;
  private readonly now: () => number;
  private readonly cachePrepDeadlineMs: number;

  constructor(
    createWorker?: WorkerFactory,
    { initStallMs = 180000, cachePrepDeadlineMs = CACHE_PREP_DEADLINE_MS, now = () => Date.now() }:
      { initStallMs?: number; cachePrepDeadlineMs?: number; now?: () => number } = {},
  ) {
    this.createWorker =
      createWorker ??
      (() => new Worker(new URL('./inference-worker.ts', import.meta.url), { type: 'module' }));
    this.initStallMs = initStallMs;
    this.cachePrepDeadlineMs = cachePrepDeadlineMs;
    this.now = now;
  }

  /** Reopen the failure budget: the user asked again, or the cooldown passed. */
  resetFailures(): void {
    this.consecutiveFailures = 0;
  }

  isReady(): boolean {
    return this.modelReady && this.worker !== null;
  }

  isLoading(): boolean {
    return this.loading;
  }

  /** Which model is loaded right now, or null. Empty ids (older callers) read as unknown. */
  getModelId(): string | null {
    return this.isReady() ? this.loadedModelId : null;
  }

  /**
   * Initialize the worker, load parakeet.js model, and run warmup.
   * @param backend - 'webgpu-hybrid' or 'wasm'
   * @param appVersion - Current app version, for logging only. The model cache is
   *                     NO LONGER keyed on it (that forced a needless re-download
   *                     on every update); it's keyed on the model identity and
   *                     cleared only when the model itself changes.
   */
  async initialize(
    backend: 'webgpu-hybrid' | 'wasm' = 'wasm',
    appVersion?: string,
    /** Which encoder this machine can run. Decided by the caller's capability probe. */
    encoderQuant: 'fp32' | 'fp16' = 'fp32',
    /**
     * What to load: the spec main built from the registry row. Absent only for
     * `--no-model-store` (the worker's debug hub path); a failed model store
     * never reaches here as "absent". A bare urls map is read as a parakeet-js spec.
     */
    spec?: LoadSpec | Record<string, unknown>,
    /**
     * Called as bytes arrive, with the AGGREGATE across every file — already
     * throttled to whole-percent transitions. Optional: omitting it leaves the
     * download behaving exactly as before.
     */
    onProgress?: (progress: AggregateProgress) => void
  ): Promise<void> {
    if (this.loading) throw new AlreadyLoadingError();
    if (this.modelReady) return;
    if (this.consecutiveFailures > 0 && this.now() - this.lastFailureAt >= INIT_STRIKE_COOLDOWN_MS
        && switchOn('strikeReset')) {
      this.resetFailures();
    }
    if (this.consecutiveFailures >= InferenceOrchestrator.MAX_CONSECUTIVE_FAILURES) {
      throw new Error(
        `Inference worker failed ${this.consecutiveFailures} times in a row — giving up until a cooldown, a hotkey retry or a new selection`,
      );
    }

    this.loading = true;
    const myEpoch = this.teardownEpoch;
    const loadStartedAt = performance.now();
    let downloadTicks = 0;
    const logLoad = (ok: boolean) => logTiming('t_load', performance.now() - loadStartedAt, {
      ok, backend, quant: encoderQuant, source: spec ? 'disk' : 'hub', download_ticks: downloadTicks,
    });

    // One aggregator per download. parakeet reports a percentage PER FILE, so
    // forwarding raw ticks makes the user watch 0→100% once per file; and a
    // shared aggregator would let a second download open at the first's 100%.
    const aggregate = createProgressAggregator();
    this.progressSink = (tick) => {
      downloadTicks += 1;
      if (!onProgress) return;
      const agg = aggregate.push(tick);
      if (agg) onProgress(agg);
    };

    try {
      // Always prep the cache: requests persistent storage (so the ~1.2GB blob
      // survives eviction) and migrates/validates the model-cache key. Runs even
      // when appVersion is unknown — persistence must be requested regardless.
      // Keyed on the encoder variant, so switching to fp16 evicts the fp32 blobs
      // it replaces instead of leaving 2.3GB of dead weight behind.
      // Bounded: this runs before there is a worker, so the stall timer in
      // sendMessage() does not cover it.
      await withDeadline(prepareModelCache(encoderQuant), this.cachePrepDeadlineMs, 'model cache prep');

      // A dispose()/abort() landing during the cache prep above had nothing to
      // cancel (no worker, no pending request). Honour it here rather than
      // spawning a worker and loading ~2.5GB the caller already gave up on.
      if (this.teardownEpoch !== myEpoch) throw new LoadError('Initialization cancelled', 'cancelled');

      // Only create a new worker if we don't already have one
      if (!this.worker) {
        const created = this.createWorker();
        this.worker = created;
        // Persistent listener for out-of-band worker events (i.e. not tied to a
        // pending sendMessage). A lost WebGPU device — common on hybrid-GPU
        // laptops during a driver/TDR reset — surfaces here so we tear the
        // worker down and re-init cleanly on next use instead of running blind.
        created.addEventListener('message', (event: MessageEvent) => {
          if (event.data?.type !== 'device-lost') return;
          // Only act if this worker is STILL the active one. Without this, a
          // late event from a superseded worker would terminate its
          // replacement and stomp the newer init's state.
          if (this.worker !== created) return;
          console.error('[InferenceOrchestrator] WebGPU device lost — tearing down for clean re-init');
          this.lose(new LoadError('WebGPU device lost', 'device'));
        });

        // A worker whose module script never LOADS — blocked by COEP, missing,
        // or failing to parse — can never send a message. Without this listener
        // the init request stayed pending for the full timeout while `loading`
        // remained true, and CaptureApp's recovery is gated on !isLoading(), so
        // the app sat with a dead hotkey and nothing in the log. That is exactly
        // what Electron 43 produced. Same supersession guard as above.
        created.addEventListener('error', (event: ErrorEvent) => {
          if (this.worker !== created) return;
          // A blocked cross-origin load is precisely the case where the browser
          // withholds detail, so `message` is routinely empty. Say something
          // useful rather than surfacing an empty string.
          const detail = event.message || 'script failed to load (blocked, missing, or failed to parse)';
          const where = event.filename ? ` [${event.filename}:${event.lineno}]` : '';
          console.error(`[InferenceOrchestrator] worker error: ${redactUrls(detail)}${where}`);
          this.lose(new LoadError(`Inference worker error: ${detail}`, 'worker'));
        });

        // The other way a worker can go quiet without an 'error': an incoming
        // message that fails structured clone.
        created.addEventListener('messageerror', () => {
          if (this.worker !== created) return;
          console.error('[InferenceOrchestrator] worker sent an undeserializable message');
          this.lose(new LoadError('Inference worker sent an undeserializable message', 'worker'));
        });
      }

      const allowSoftwareGpu = (globalThis as any).electronAPI?.allowSoftwareGpu === true;
      const initMsg = () => this.sendMessage(
        { type: 'init', backend, encoderQuant, ...(allowSoftwareGpu ? { allowSoftwareGpu } : {}), ...(isLoadSpec(spec) ? { spec } : { urls: spec }) },
        'ready',
        // 3 min WITHOUT PROGRESS. The old 900_000ms was not a timeout, it was a
        // hang: 15 minutes of `loading === true` with recovery disabled behind
        // !isLoading(). But replacing it with a 3-minute TOTAL budget made a
        // first-run download impossible — see sendMessage().
        this.initStallMs
      );
      // A GPU row runs between the sentinel (written in main BEFORE the first GPU session) and the record. The
      // canary lives in the loader's load proof; `ready` only arrives when it passed, so an absent proof block is
      // recorded as not measured (null), never as 0. A process that dies in here leaves the sentinel for main.
      const gpuRow = backend.startsWith('webgpu') && isLoadSpec(spec);
      const ready: any = gpuRow
        ? await gatedLoad(bridgeFromWindow(), { model_id: (spec as LoadSpec).modelId, variant: (spec as LoadSpec).variant ?? encoderQuant },
          Number.POSITIVE_INFINITY, async () => {
            const t0 = performance.now();
            const r: any = await initMsg();
            return Object.assign({ canaryWer: r?.proof?.canaryWer ?? null, rtf: r?.proof?.rtf ?? null, differential: r?.proof?.differential ?? null, loadMs: Math.round(performance.now() - t0) }, { ready: r });
          }, false, this.gpuSlot).then((o: any) => o.ready)
        : await initMsg();
      if (gpuRow) this.gpuHeld = (spec as LoadSpec).modelId;

      this.modelReady = true;
      this.loadedModelId = (isLoadSpec(spec) ? spec.modelId : null)
        || (typeof ready?.modelId === 'string' && ready.modelId ? ready.modelId : null);
      this.consecutiveFailures = 0;
      this.transcribeErrors = 0;
      logLoad(true);
      // Only now that this variant has loaded may the other one's cached bytes
      // go. Not for the wasm fallback, which replaces nothing the GPU uses.
      if (backend.startsWith('webgpu')) void commitModelCache(encoderQuant);
      console.log(`[InferenceOrchestrator] Model loaded and ready${appVersion ? ` (app v${appVersion})` : ''}`);
    } catch (err) {
      // Tear the worker down on failure. A half-initialized worker still holds
      // a partial ~2.5GB model in memory; reusing it on the next attempt
      // compounds RAM and never recovers. disposeSync() terminates + nulls it
      // so the next initialize() starts from a clean worker. No auto-retry —
      // the user/CaptureApp re-triggers init, avoiding a retry storm on an
      // already memory-pressured machine.
      this.consecutiveFailures += 1;
      this.lastFailureAt = this.now();
      logLoad(false);
      console.error(`[InferenceOrchestrator] Init failed (${this.consecutiveFailures}) — disposing worker for clean retry:`, errorForLog(err));
      this.disposeSync();
      // RETHROW. Swallowing this made the failure invisible to the caller,
      // whose 3-strike backoff counter was then reset on every attempt and
      // could never trip — leaving an unbounded 15s re-init loop that reloaded
      // the model forever. It also reported a false "model ready" to main.
      throw err;
    } finally {
      this.loading = false;
      // Cleared on BOTH paths. Left set, a late tick from a worker this init
      // already abandoned would report progress against whatever came next.
      this.progressSink = null;
    }
  }

  /**
   * Transcribe raw PCM audio.
   * @param pcm - Float32Array of 16kHz mono audio samples
   * @param sampleRate - Sample rate (should be 16000)
   */
  async transcribe(
    pcm: Float32Array,
    sampleRate: number = 16000,
    /** `{words:true}` asks for word timestamps too. Omitted: the call is exactly as before. */
    options?: { words?: boolean },
  ): Promise<TranscriptionResult> {
    if (!this.worker || !this.modelReady) {
      throw new Error('Model not loaded');
    }

    // Transfer the PCM rather than letting structured clone copy it. At the
    // 600s cap that is 38.4MB copied per transcription for no reason. Transfer
    // detaches `pcm` in this thread — safe because CaptureApp passes a trimmed
    // copy and retains the original separately for the diagnostics WAV.
    const result = await this.run(
      { type: 'transcribe', audio: pcm, sampleRate, ...(options?.words ? { words: true } : {}) },
      'transcription-result',
      [pcm.buffer],
    );

    return {
      text: result.text as string,
      processingTime: result.processingTime as number,
      confidence: result.confidence as number | undefined,
      metrics: result.metrics as Record<string, number> | undefined,
      ...(Array.isArray(result.words) ? { words: result.words as Array<Record<string, unknown>> } : {}),
    };
  }

  /** Recorded windows in one request (rows with `recorded.batch`). Same health rule as transcribe(). */
  async transcribeBatch(
    pcms: Float32Array[],
    sampleRate: number = 16000,
    options?: { words?: boolean },
  ): Promise<Array<{ text: string; words?: Array<Record<string, unknown>> }>> {
    if (!this.worker || !this.modelReady) throw new Error('Model not loaded');
    const result = await this.run(
      { type: 'transcribe-batch', audios: pcms, sampleRate, ...(options?.words ? { words: true } : {}) },
      'transcription-batch-result',
      pcms.map((p) => p.buffer),
    );
    return result.results as Array<{ text: string; words?: Array<Record<string, unknown>> }>;
  }

  /**
   * A native streaming model: feed it new 16 kHz audio and get everything it has
   * said since the last `start`. Same health rule as transcribe().
   */
  async stream(pcm: Float32Array, o: { start: boolean; end: boolean }): Promise<{ text: string }> {
    if (!this.worker || !this.modelReady) throw new Error('Model not loaded');
    const result = await this.run({ type: 'stream', audio: pcm, start: o.start, end: o.end }, 'stream-result', [pcm.buffer]);
    return { text: String(result.text ?? '') };
  }

  /** One decode request, counted against the worker's health. */
  private async run(message: Record<string, unknown>, responseType: string, transfer: Transferable[]): Promise<Record<string, unknown>> {
    let result: Record<string, unknown>;
    try {
      result = await this.sendMessage(message, responseType, 120000, transfer);
    } catch (error) {
      // A dead device or a hung worker can leave this still saying ready. A bad
      // input must not cost the loaded model. (A teardown has already cleared
      // modelReady, so it is not counted.)
      const unhealthy = error instanceof LoadError && (error.timedOut || error.phase === 'device');
      if (unhealthy && this.isReady() && ++this.transcribeErrors >= MAX_TRANSCRIBE_ERRORS
          && switchOn('transcribeTeardown')) {
        console.error('[InferenceOrchestrator] transcription keeps failing — tearing the worker down');
        this.lose(error as Error);
      }
      throw error;
    }
    this.transcribeErrors = 0;
    return result;
  }

  dispose(): void {
    this.disposeSync();
  }

  /**
   * Hard-cancel any in-flight inference by terminating the worker.
   * parakeet.js's model.transcribe() has no cooperative cancel, so terminate is
   * the only true abort — and it prevents a timed-out job from corrupting the
   * next transcription via the shared, single-in-flight worker. The caller is
   * responsible for re-initializing (lazily, on next use) before transcribing
   * again; this stays warm-by-default and only pays the reload cost after an
   * abnormal timeout.
   */
  abort(): void {
    this.disposeSync();
  }

  /** Tear down for a cause the app did not ask for. */
  private lose(reason: Error): void {
    const wasReady = this.modelReady;
    this.disposeSync(reason);
    if (wasReady) this.onLost?.(reason.message);
  }

  private disposeSync(reason?: Error): void {
    // Signals any in-flight initialize() that it has been superseded, even if
    // it is currently in a phase with nothing concrete to cancel.
    this.teardownEpoch++;

    // Settle the in-flight request BEFORE terminating. terminate() makes a
    // reply impossible, so an unsettled promise would sit until its own
    // timeout — 900_000ms for init, which is the 15-minute wedge: `loading`
    // stays true that whole time and the recovery path is gated on !isLoading().
    const pending = this.pending;
    if (pending) {
      this.pending = null;
      pending.reject(reason ?? new LoadError('Inference worker torn down', 'cancelled'));
    }

    if (this.worker) {
      try { this.worker.postMessage({ type: 'dispose' }); } catch { /* ok */ }
      this.worker.terminate();
      this.worker = null;
    }
    if (this.gpuHeld) { this.gpuSlot.release(this.gpuHeld); this.gpuHeld = null; }
    this.modelReady = false;
    this.loadedModelId = null;

    // `loading` is deliberately NOT cleared here — it is owned by
    // initialize()'s finally block, which runs when the rejection above
    // unwinds it. Clearing it here would let a dispose() landing mid-init
    // reopen the guard, so a second initialize() could race the first and
    // spawn a second worker (~2.5GB of model each).
  }

  private sendMessage(
    message: Record<string, unknown>,
    responseType: string,
    timeoutMs: number,
    transfer?: Transferable[]
  ): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      const worker = this.worker;
      if (!worker) { reject(new Error('Worker not available')); return; }

      /**
       * The timeout measures SILENCE, not elapsed time, and every progress
       * message rearms it.
       *
       * As a total budget this made the first-run model download impossible.
       * The encoder falls back to fp32 when `shader-f16` is unavailable, so the
       * payload is 2,322 MB; finishing inside 180s demands 12.9 MB/s. Observed
       * on a real first run at ~7 MB/s: the download reached 53% at the
       * deadline, the worker was disposed, CaptureApp re-initialised, and the
       * download restarted from 0% — forever, never once completing, while the
       * log showed steady healthy progress the whole time.
       *
       * "Nothing has happened for three minutes" is the condition actually
       * worth acting on. A genuine hang still trips it, because a hung worker
       * sends no progress either.
       */
      let timeout: ReturnType<typeof setTimeout>;
      const arm = () => {
        clearTimeout(timeout);
        timeout = setTimeout(() => {
          cleanup();
          reject(new LoadError(`Worker sent nothing for ${timeoutMs}ms`, 'worker', { timedOut: true }));
        }, timeoutMs);
      };
      arm();

      const handler = (event: MessageEvent) => {
        const data = event.data;
        if (data.type === responseType) { cleanup(); resolve(data); }
        else if (data.type === 'error') {
          cleanup();
          const failure = new LoadError(data.message, data.phase ?? 'worker', { bytesVerified: data.bytesVerified === true });
          // Why a loader refused (loader-unavailable, not-installed, ...), for the reason shown to the user.
          if (typeof data.code === 'string') (failure as any).code = data.code;
          // The load proof ran on the GPU and its answer was wrong: the only non-capability failure recorded as `failed`.
          if (data.proofFailed === true) (failure as any).proofFailed = true;
          reject(failure);
        }
        else if (data.type === 'download-progress') {
          // arm() fires on every RAW tick, never on the throttled forward below.
          // Throttling the stall timer would let a slow-but-alive download be
          // killed as hung between two whole-percent transitions.
          arm();
          this.progressSink?.({ file: data.file, loaded: data.loaded, total: data.total });
          console.log(`[Download] ${data.file}: ${(data.loaded / 1024 / 1024).toFixed(1)}/${(data.total / 1024 / 1024).toFixed(1)} MB (${data.pct}%)`);
        }
      };

      const cleanup = () => {
        clearTimeout(timeout);
        // Remove from the worker this request was posted to, not from
        // `this.worker`, which teardown may already have nulled.
        worker.removeEventListener('message', handler);
        if (this.pending === entry) this.pending = null;
      };

      // Registered so disposeSync() can settle this request instead of
      // leaving it pending until `timeoutMs`.
      const entry = { reject: (err: Error) => { cleanup(); reject(err); } };
      this.pending = entry;

      worker.addEventListener('message', handler);
      worker.postMessage(message, transfer ?? []);
    });
  }
}
