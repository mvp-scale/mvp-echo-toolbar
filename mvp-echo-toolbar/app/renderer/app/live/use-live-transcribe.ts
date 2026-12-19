/**
 * Live transcribe in the capture window (plan 3c): the state machine that ties
 * the shortcut press, the audio capture, the rolling-chunk session and the
 * clipboard together. CaptureApp has no UI; this has none either.
 *
 *   idle -> starting -> live -> finishing -> idle
 *
 * `createLiveController` is plain TypeScript with every effect injected, so it
 * is tested without a browser. `useLiveTranscribe` is the thin React wrapper
 * CaptureApp mounts: it owns the one controller and the shortcut subscription.
 *
 * Rules held here:
 *  - raw PCM only; audio is read, never filtered (AudioCapture.readRaw);
 *  - the routing plan is frozen at start, exactly as in batch dictation;
 *  - a live session and a batch recording never run together;
 *  - the final text is what the emitter released (append-only), copied through
 *    the same verified clipboard call as batch, and stored for the popup the same way;
 *  - dictated text is never logged (counts and codes only).
 */
import { useEffect, useState } from 'react';
import { planCapture, FALLBACK_MODEL, type CapturePlan, type EngineStateRecord } from '../capture-plan';
import { emptyReason, safetyTimeoutMs, shouldSalvage, type KeptRecording } from '../recording-job';
import {
  EVENT_SIGNALS, LIVE_SIGNALS, liveRefusedSignal, liveStoppedSignal, micErrorSignal, swapSignal, type Signal,
} from '../state-signal';
import { CAPTURE_STOP_DEADLINE_MS, START_WATCHDOG_MS, withDeadline } from '../deadlines';
import { CLIPBOARD_DEADLINE_MS } from '../ipc-deadlines';
import { logTiming } from '../timing';
import { ilog } from '../diag';
import { resampleTo16k } from '../audio/AudioCapture';
import { liveConfigFor, LIVE_MAX_S, LIVE_WARN_S, type LiveConfig } from './live-config';
import { createLiveSession, type ChunkResult, type LiveSession } from './live-session';
import { createVad, type Vad } from './vad';
import { liveApi, type LiveApi, type LiveView } from './live-api';

export type LivePhase = 'idle' | 'starting' | 'live' | 'finishing';

/** What the controller needs from AudioCapture (a subset, so tests can fake it). */
export interface LiveCapture {
  startRawRecording(): Promise<void>;
  stopRawRecording(): Promise<{ pcm: Float32Array; sampleRate: number; diag?: Record<string, any> }>;
  abortRawRecording(): void;
  cleanup(): void;
  readRaw(fromS: number, toS: number): { pcm: Float32Array; rate: number };
  capturedSeconds(): number;
  onPcmProgress?: (capturedS: number) => void;
}

type Api = Partial<LiveApi> & {
  copyToClipboard?: (text: string) => Promise<{ success?: boolean } | undefined>;
  webgpuStoreTranscription?: (v: Record<string, unknown>) => Promise<unknown> | void;
};

export interface LiveDeps {
  audio: LiveCapture;
  orchestrator: {
    isReady(): boolean;
    transcribe(pcm: Float32Array, rate?: number, opts?: { words?: boolean }): Promise<{
      text: string; processingTime?: number; words?: Array<Record<string, unknown>>;
    }>;
    /** Native streaming models: feed new audio, get everything said since `start`. */
    stream?(pcm: Float32Array, o: { start: boolean; end: boolean }): Promise<{ text: string }>;
  };
  /** The live GPU model is not the loaded one: ask main to load it. The press records nothing. */
  swap?(modelId: string): unknown;
  /** Speech detector, one per session. Default: Silero in this window. */
  vad?(): Vad;
  getState(): EngineStateRecord | null;
  getLanguage(): string;
  signal(s: Signal): void;
  /** The ONE ding for a live session, played the moment the stop takes effect (delivery plays none). */
  stopCue?(): void;
  /** What a batch dictation is doing right now. */
  batch: { recording(): boolean; starting(): boolean; processing(): boolean };
  /** A dictation press lets a not-ready GPU model recover; a live press does the same. */
  kickInit(): void;
  /** What to say when the chosen engine cannot record yet (the dictation refusal). */
  refusal(): Signal;
  kept: KeptRecording;
  /** Live ended (any way): the caller flushes deferred work and repaints the baseline. */
  onIdle(): void;
  api?: () => Api;
  to16k?: (pcm: Float32Array, rate: number) => Promise<Float32Array>;
  now?: () => number;
}

export interface LiveController {
  /** The live shortcut was pressed. */
  toggle(): Promise<void>;
  /**
   * End the session NOW from any phase (main sends this whenever the live key is pressed with a session open, and when
   * live typing cannot continue). live: stop and deliver as usual; starting: abort and release the mic; finishing
   * or idle: nothing to do. Idempotent.
   */
  stopNow(): Promise<void>;
  phase(): LivePhase;
  /** True from the press until it has fully ended: a batch press must be refused. */
  isBusy(): boolean;
  /** The capture callbacks; true means live consumed the event. */
  handleReady(latencyMs: number): boolean;
  handleLost(reason: string): boolean;
  handleStalled(): boolean;
  dispose(): void;
}

const LIVE_SUPPORT_DEADLINE_MS = 3_000;
/** A decode is at most 28 s of audio; a slow CPU model still answers well inside this. */
const LIVE_CHUNK_DEADLINE_MS = 120_000;
const RATE = 16000;
/** Past LIVE_MAX_S by wall clock, so the frame count wins while frames arrive. */
const LIVE_WALL_GRACE_MS = 5_000;

const copyOf = (pcm: Float32Array): Float32Array => pcm.slice();

export function createLiveController(d: LiveDeps): LiveController {
  const now = d.now ?? (() => performance.now());
  const to16k = d.to16k ?? resampleTo16k;
  const api = (): Api => (d.api ? d.api() : (liveApi() as Api));

  let phase: LivePhase = 'idle';
  let gen = 0; // a late result after abort, reset or dispose is dropped
  let session: LiveSession | null = null;
  let plan: CapturePlan | null = null;
  let cfg: LiveConfig | null = null;
  let startedAt = 0;
  let warned = false;
  let firstPartialLogged = false;
  let terminalReason: string | null = null;
  let wallLimit: ReturnType<typeof setTimeout> | undefined;

  const log = (line: string) => { try { ilog(line); } catch { /* logging must not break live */ } };

  function sendView(v: LiveView) {
    try { Promise.resolve(api().liveUpdate?.(v)).catch(() => {}); } catch { /* popup view is best-effort */ }
  }

  /** A press that will not become a session: say why, and tell main, which has already started the typer. */
  function refuse(signal: Signal) {
    d.signal(signal);
    sendView({ active: false, committed: '', tentative: '', seq: 0 });
  }

  /** Back to idle from any path. The popup is told live ended, whatever else failed. */
  function finish() {
    phase = 'idle';
    session = null;
    plan = null;
    cfg = null;
    warned = false;
    terminalReason = null;
    d.audio.onPcmProgress = undefined;
    d.onIdle();
  }

  /** Throw the session away: nothing it still returns will land. */
  function abortAll(opts: { audio?: boolean } = {}) {
    gen++;
    clearTimeout(wallLimit);
    const s = session;
    d.audio.onPcmProgress = undefined;
    try { s?.abort(); } catch { /* ok */ }
    if (opts.audio) { try { d.audio.abortRawRecording(); } catch { /* ok */ } }
  }

  /** What main says about this model's live run: whether it can, how it streams, how to emit. Bounded. */
  async function decide(p: CapturePlan): Promise<{ cfg: LiveConfig } | { refuse: string }> {
    let r: Awaited<ReturnType<NonNullable<Api['liveSupport']>>> | undefined;
    try {
      const ask = api().liveSupport;
      if (ask) r = await withDeadline(ask(p.modelId), LIVE_SUPPORT_DEADLINE_MS, 'live:support');
    } catch { /* unanswered: rely on the first decode's own terminal error */ }
    // For a GPU model `supported` is about main's chunk channel, which it does not use.
    if (p.engine !== 'webgpu' && r && r.supported === false) return { refuse: r.reason || 'this model cannot run live' };
    return {
      cfg: liveConfigFor(p.engine, {
        none: p.engine !== 'webgpu' && r?.mode === 'none',
        streaming: p.engine === 'webgpu' && r?.streaming === true && !!d.orchestrator.stream,
        emit: r?.emit,
      }),
    };
  }

  function transcribeChunk(p: CapturePlan, c: LiveConfig, language: string) {
    return async (pcm16k: Float32Array, chunk: { seq: number; final: boolean }): Promise<ChunkResult> => {
      if (p.engine === 'webgpu') {
        if (!d.orchestrator.isReady()) {
          return { ok: false, code: 'model-unavailable', error: 'The GPU model is not loaded', terminal: true };
        }
        try {
          const r = c.mode === 'stream'
            ? await d.orchestrator.stream!(copyOf(pcm16k), { start: chunk.seq === 0, end: chunk.final })
            : await d.orchestrator.transcribe(copyOf(pcm16k), RATE);
          return { ok: true, text: typeof r.text === 'string' ? r.text : '' };
        } catch {
          return { ok: false, code: 'run-failed', error: 'The GPU model could not transcribe this chunk', terminal: false };
        }
      }
      const send = api().liveTranscribeChunk;
      if (!send) return { ok: false, code: 'live-unsupported', error: 'Live is not available in this build', terminal: true };
      try {
        const copy = copyOf(pcm16k);
        const reply = await withDeadline(
          send(copy.buffer as ArrayBuffer, { model: p.modelId, language, seq: chunk.seq }),
          LIVE_CHUNK_DEADLINE_MS, 'live:transcribe-chunk',
        );
        if (reply?.success) return { ok: true, text: typeof reply.text === 'string' ? reply.text : '' };
        return {
          ok: false, code: String(reply?.code || 'run-failed'),
          error: String(reply?.error || 'The model could not transcribe this chunk'),
          terminal: reply?.terminal === true,
        };
      } catch (e: any) {
        return { ok: false, code: e?.name === 'DeadlineError' ? 'timeout' : 'transport', error: 'The model did not answer', terminal: false };
      }
    };
  }

  function makeSession(p: CapturePlan, c: LiveConfig, language: string): LiveSession {
    const myGen = gen;
    return createLiveSession({
      cfg: c,
      readRaw: (a, b) => d.audio.readRaw(a, b),
      to16k,
      vad: d.vad ? d.vad() : createVad(undefined, log),
      transcribe: transcribeChunk(p, c, language),
      publish: (v) => {
        if (myGen !== gen) return;
        if (!firstPartialLogged && v.active && v.committed) {
          firstPartialLogged = true;
          logTiming('t_live_first_partial', now() - startedAt, { mode: c.mode });
        }
        sendView(v);
      },
      onTerminal: (reason) => {
        if (myGen !== gen) return;
        terminalReason = reason;
        log('live: the model ended the session');
        // From inside a chunk: leave the chunk first, then stop.
        if (phase === 'live') queueMicrotask(() => { if (myGen === gen) void stop(); });
      },
      log,
    });
  }

  async function start(): Promise<void> {
    d.kickInit();
    const state = d.getState() ?? ({ engine: 'local', modelId: FALLBACK_MODEL } as EngineStateRecord);
    const p = planCapture(state, { orchestratorReady: d.orchestrator.isReady(), mode: 'live' });
    if (p.swapTo) {
      // Nothing records, so nothing is dropped: the press says why and asks for the model.
      log('live: not recording — switching GPU model');
      refuse(swapSignal());
      try { Promise.resolve(d.swap?.(p.swapTo)).catch(() => {}); } catch { /* the next press asks again */ }
      return;
    }
    if (p.blocked) {
      log(`live: not recording — ${p.reason}`);
      refuse(d.refusal());
      return;
    }
    const myGen = ++gen;
    phase = 'starting';
    plan = p;
    startedAt = now();
    warned = false;
    firstPartialLogged = false;
    terminalReason = null;
    d.signal(LIVE_SIGNALS.recording);

    const decided = await decide(p);
    if (myGen !== gen) return;
    if ('refuse' in decided) {
      log('live: refused by the model');
      refuse(liveRefusedSignal(decided.refuse));
      finish();
      return;
    }
    cfg = decided.cfg;
    const language = d.getLanguage();
    const s = makeSession(p, cfg, language);
    session = s;
    if (cfg.mode === 'none') d.signal(LIVE_SIGNALS.noPreview);
    sendView({ active: true, committed: '', tentative: '', seq: 0 });

    d.audio.onPcmProgress = (capturedS: number) => {
      if (myGen !== gen || (phase !== 'live' && phase !== 'starting')) return;
      s.onAudio(capturedS);
      if (phase !== 'live') return;
      if (!warned && capturedS >= LIVE_WARN_S) {
        warned = true;
        d.signal(EVENT_SIGNALS.countdownWarning);
      }
      if (capturedS >= LIVE_MAX_S) {
        log(`live: auto-stopping at ${Math.round(capturedS)}s`);
        void stop();
      }
    };

    const watchdog = setTimeout(() => {
      if (myGen !== gen || phase !== 'starting') return;
      log(`live: START WATCHDOG — start did not complete in ${START_WATCHDOG_MS / 1000}s`);
      abortAll({ audio: true });
      sendView({ active: false, committed: '', tentative: '', seq: 0 });
      d.audio.cleanup();
      d.signal(EVENT_SIGNALS.startTimedOut);
      finish();
    }, START_WATCHDOG_MS);

    try {
      await d.audio.startRawRecording();
    } catch (error) {
      clearTimeout(watchdog);
      if (myGen !== gen) return;
      log('live: start failed');
      abortAll();
      sendView({ active: false, committed: '', tentative: '', seq: 0 });
      d.audio.cleanup(); // tear down any half-opened stream or context
      d.signal(micErrorSignal(error));
      finish();
      return;
    }
    clearTimeout(watchdog);
    if (myGen !== gen) {
      // Reset while the mic was opening: do not leak the just-acquired stream.
      d.audio.cleanup();
      return;
    }
    phase = 'live';
    // The frame-driven limit never fires if frames stop arriving.
    wallLimit = setTimeout(() => {
      if (myGen !== gen || phase !== 'live') return;
      log('live: auto-stopping at the wall-clock limit');
      terminalReason ??= 'the time limit was reached';
      void stop();
    }, LIVE_MAX_S * 1000 + LIVE_WALL_GRACE_MS);
    d.signal(cfg.mode === 'none' ? LIVE_SIGNALS.noPreview : LIVE_SIGNALS.recording);
    // A terminal answer that arrived while the mic was still opening.
    if (terminalReason) queueMicrotask(() => { if (myGen === gen) void stop(); });
  }

  /** Stop recording, finish the last chunk, deliver. */
  async function stop(): Promise<void> {
    if (phase !== 'live' || !session || !plan) return;
    const myGen = gen;
    const s = session;
    const p = plan;
    const t0 = now();
    phase = 'finishing';
    clearTimeout(wallLimit);
    // The ding is the stop confirmation: immediate, once (stop() runs once per session). Delivery stays silent.
    try { d.stopCue?.(); } catch { /* a cue must not break live */ }
    d.audio.onPcmProgress = undefined;
    d.signal(EVENT_SIGNALS.processing);

    let rec: Awaited<ReturnType<LiveCapture['stopRawRecording']>>;
    try {
      rec = await withDeadline(d.audio.stopRawRecording(), CAPTURE_STOP_DEADLINE_MS, 'stopRawRecording');
    } catch {
      if (myGen !== gen) return;
      log('live: could not stop the capture');
      abortAll();
      sendView({ active: false, committed: '', tentative: '', seq: 0 });
      d.audio.cleanup();
      d.signal(EVENT_SIGNALS.stopTimedOut);
      finish();
      return;
    }
    if (myGen !== gen) return;

    const pcm = rec.pcm ?? new Float32Array(0);
    const durationSec = pcm.length / RATE;
    const mutedMs = Number(rec.diag?.mutedMs ?? 0) || 0;
    if (pcm.length === 0) {
      abortAll();
      sendView({ active: false, committed: '', tentative: '', seq: 0 });
      d.signal(EVENT_SIGNALS.noAudio);
      finish();
      return;
    }
    const job = {
      plan: { modelId: p.modelId }, language: d.getLanguage(), durationSec, mutedMs, pcm, sampleRate: RATE,
    };

    // Raw PCM can be retried on a CPU or GPU model; a server takes only the recorder's webm.
    const holdable = p.engine !== 'remote';
    let result: { text: string; chunks: number; failedChunks: number };
    try {
      result = await withDeadline(s.stop({ pcm16k: pcm }), safetyTimeoutMs(durationSec), 'live-finish');
    } catch {
      if (myGen !== gen) return;
      log('live: finishing took too long');
      abortAll();
      sendView({ active: false, committed: '', tentative: '', seq: 0 });
      if (holdable) d.kept.keep(job);
      d.signal(EVENT_SIGNALS.timedOut);
      finish();
      return;
    }
    if (myGen !== gen) return;

    const text = (result.text ?? '').trim();
    const failed = result.failedChunks > 0;
    logTiming('t_live_final', now() - t0, { chunks: result.chunks, failed: result.failedChunks, chars: text.length });

    if (!text) {
      if (holdable && (failed || terminalReason)) d.kept.keep(job);
      if (terminalReason) d.signal(liveStoppedSignal(terminalReason));
      else if (failed) d.signal(EVENT_SIGNALS.transcriptionFailed);
      else if (emptyReason(mutedMs, durationSec) === 'muted') d.signal(EVENT_SIGNALS.micMuted);
      else d.signal(EVENT_SIGNALS.nothingHeard);
      finish();
      return;
    }

    // Same clipboard call as batch: no answer is "not verified".
    let copied = false;
    try {
      const r = await withDeadline<{ success?: boolean } | undefined>(
        Promise.resolve(api().copyToClipboard?.(text)), CLIPBOARD_DEADLINE_MS, 'copyToClipboard',
      );
      copied = !!r?.success;
    } catch { copied = false; }
    if (myGen !== gen) return;

    // The popup keeps the text for a manual copy whatever happened above.
    try {
      Promise.resolve(api().webgpuStoreTranscription?.({
        text,
        processingTime: Math.round(now() - t0),
        engine: `live · ${p.engine} (${p.modelId})`,
        model: p.modelId,
        language: 'en',
      })).catch(() => {});
    } catch { /* ok */ }

    // Spare audio (all of it is text) never replaces another recording's only copy.
    if (holdable && (failed || (!copied && !d.kept.isOnlyCopy()))) d.kept.keep(job, { transcribed: !failed });
    log(`live: ${text.length} chars · ${result.chunks} chunks · ${result.failedChunks} failed · ${copied ? 'copied' : 'copy FAILED'} · rec ${durationSec.toFixed(1)}s`);

    if (!copied) d.signal(EVENT_SIGNALS.copyFailed);
    else if (terminalReason) d.signal(liveStoppedSignal(terminalReason));
    else if (failed) d.signal(LIVE_SIGNALS.partlyFailed);
    else d.signal({ ...EVENT_SIGNALS.delivered, cue: null }); // the ding already played at stop
    finish();
  }

  return {
    async toggle() {
      if (phase === 'starting') { d.signal(EVENT_SIGNALS.busyStarting); return; }
      if (phase === 'finishing') { refuse(EVENT_SIGNALS.busyProcessing); return; }
      if (phase === 'live') { await stop(); return; }
      // idle: a live session never starts over a dictation
      if (d.batch.processing()) { refuse(EVENT_SIGNALS.busyProcessing); return; }
      if (d.batch.starting()) { refuse(EVENT_SIGNALS.busyStarting); return; }
      if (d.batch.recording()) { refuse(LIVE_SIGNALS.blockedByDictation); return; }
      await start();
    },
    async stopNow() {
      if (phase === 'live') { await stop(); return; }
      if (phase !== 'starting') return; // finishing: already ending; idle: nothing to end
      log('live: stopped while starting');
      abortAll({ audio: true });
      sendView({ active: false, committed: '', tentative: '', seq: 0 });
      d.audio.cleanup();
      finish();
    },
    phase: () => phase,
    isBusy: () => phase !== 'idle',
    handleReady(latencyMs) {
      if (phase !== 'starting' && phase !== 'live') return false;
      d.signal(EVENT_SIGNALS.micLive); // the "talk now" cue
      d.signal(cfg?.mode === 'none' ? LIVE_SIGNALS.noPreview : LIVE_SIGNALS.recording);
      ilog(`● live in ${latencyMs}ms`);
      return true;
    },
    handleLost(reason) {
      if (phase !== 'starting' && phase !== 'live') return false;
      const seconds = d.audio.capturedSeconds();
      log(`live: capture lost mid-session (${reason}) after ${seconds.toFixed(1)}s`);
      if (phase === 'live' && shouldSalvage(seconds)) {
        void stop();
        // After the stop has painted 'processing', so the reason stays visible.
        d.signal(EVENT_SIGNALS.micSalvaged);
        return true;
      }
      abortAll();
      sendView({ active: false, committed: '', tentative: '', seq: 0 });
      d.audio.cleanup();
      d.signal(EVENT_SIGNALS.micLost);
      finish();
      return true;
    },
    handleStalled() {
      if (phase !== 'starting' && phase !== 'live') return false;
      abortAll({ audio: true });
      sendView({ active: false, committed: '', tentative: '', seq: 0 });
      d.signal(EVENT_SIGNALS.micSilent);
      finish();
      return true;
    },
    dispose() {
      if (phase === 'idle') return;
      abortAll({ audio: true });
      sendView({ active: false, committed: '', tentative: '', seq: 0 });
      phase = 'idle';
      session = null;
    },
  };
}

/** Mounted by CaptureApp: one controller for the window's life, bound to the live shortcut. */
export function useLiveTranscribe(deps: LiveDeps): LiveController {
  const [controller] = useState(() => createLiveController(deps));
  useEffect(() => {
    const api = (deps.api ? deps.api() : liveApi()) as Api;
    const unsubscribe = api.onLiveShortcutToggle?.(() => { void controller.toggle(); });
    const unsubscribeStop = api.onLiveShortcutStop?.(() => { void controller.stopNow(); });
    return () => {
      if (typeof unsubscribe === 'function') unsubscribe();
      if (typeof unsubscribeStop === 'function') unsubscribeStop();
      controller.dispose();
    };
  }, []);
  return controller;
}
