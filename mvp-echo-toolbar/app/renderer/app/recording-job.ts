/**
 * recording-job — what happens to one recording after the stop.
 *
 * The rule (CW-05 / EN-07): audio the user spoke is delivered, or it is kept.
 * "Kept" means in renderer memory only, at most one, for a bounded time, and
 * retried only when the user asks. It carries the plan it was recorded under;
 * a retry goes to the model NOW in use when the audio can go there (capture-plan
 * routeRetry), because the model it was recorded for may be the one that failed.
 *
 * Nothing here judges capability: a failure or timeout keeps the audio and says
 * so. It never touches model files or backend markers.
 *
 * Pure: no React, DOM or Electron. CaptureApp supplies the effects.
 */
import { removeFillers } from '../../stt/filler-words.mjs';

// ── Silence trimming (Parakeet is VAD-sensitive) ──
// threshold kept BELOW the silent-capture gate (0.005) so a quiet-but-real
// recording is never fully trimmed to nothing; generous pad preserves onsets.
export function trimSilence(audio: Float32Array, threshold = 0.004): Float32Array {
  let start = 0, end = audio.length - 1;
  while (start < end && Math.abs(audio[start]) < threshold) start++;
  while (end > start && Math.abs(audio[end]) < threshold) end--;
  const pad = 3200; // 200ms at 16kHz
  const trimmed = audio.slice(Math.max(0, start - pad), Math.min(audio.length, end + pad + 1));
  // Never hand the model a near-empty buffer (a too-aggressive trim yields empty
  // transcriptions): if trimming nuked almost everything, use the original audio.
  if (trimmed.length < 4800 && audio.length >= 4800) return audio; // <0.3s → original
  return trimmed;
}

/** transcribe() TRANSFERS its input, so it must never be handed the kept array. */
function expendableCopy(pcm: Float32Array): Float32Array {
  const trimmed = trimSilence(pcm);
  return trimmed === pcm ? pcm.slice() : trimmed;
}

export interface RecordingJob {
  /** Frozen at record start. */
  readonly plan: { readonly modelId: string };
  readonly language: string;
  readonly durationSec: number;
  readonly mutedMs: number;
  /** Raw path: the full, untrimmed capture. */
  readonly pcm?: Float32Array;
  readonly sampleRate?: number;
  /** Engine path: the recorder's bytes. */
  readonly webm?: Uint8Array;
}

/**
 * Stop the capture and describe what it produced; null if nothing was captured.
 * Routes on `wasRawPcm`, the mode frozen at start, and on nothing live (CW-04).
 */
export async function collectRecording(input: {
  wasRawPcm: boolean;
  plan: { readonly modelId: string };
  language: string;
  elapsedSec: number;
  stopRaw: () => Promise<{ pcm: Float32Array; sampleRate: number; diag: Record<string, any> }>;
  stopWebm: () => Promise<ArrayBuffer>;
  webmMutedMs: () => number;
}): Promise<(RecordingJob & { capture?: any }) | null> {
  const { wasRawPcm, plan, language, elapsedSec } = input;
  if (wasRawPcm) {
    const capture = await input.stopRaw();
    const { pcm, sampleRate, diag } = capture;
    if (pcm.length === 0) return null;
    return { plan, language, durationSec: pcm.length / sampleRate, mutedMs: diag?.mutedMs ?? 0, pcm, sampleRate, capture };
  }
  const buffer = await input.stopWebm();
  if (buffer.byteLength === 0) return null;
  // A typed array, never Array.from(): that cost ~450ms for 8MB (EN-11).
  return { plan, language, durationSec: elapsedSec, mutedMs: input.webmMutedMs(), webm: new Uint8Array(buffer) };
}

/** Audio seconds decoded per second that a model is assumed to manage when the registry has not measured it. */
export const DEFAULT_X_REALTIME = 8;

/**
 * How long processing may take before the run is abandoned. Never under the old
 * flat 60s; longer for long audio. `xRealtime` is the model's MEASURED speed from the
 * registry (audio seconds per second, slowest run); without one, 8x is assumed.
 */
export function safetyTimeoutMs(durationSec: number, xRealtime?: number | null): number {
  const x = typeof xRealtime === 'number' && Number.isFinite(xRealtime) && xRealtime > 0 ? xRealtime : DEFAULT_X_REALTIME;
  return Math.max(60_000, Math.round(30_000 + (durationSec * 1000) / x));
}

export const KEPT_RECORDING_TTL_MS = 15 * 60 * 1000;

export interface KeptRecording {
  /** `transcribed`: its words exist as text too, so the audio is a spare. */
  keep: (job: RecordingJob, held?: { transcribed?: boolean }) => void;
  get: () => RecordingJob | null;
  /** Swap the held recording for its re-planned self: same life, no change event. No-op if nothing is held. */
  replace: (job: RecordingJob) => void;
  /** The held audio is the only copy of what was said. */
  isOnlyCopy: () => boolean;
  clear: () => void;
}

/** Holds at most one recording. `onChange` fires only when held/not-held flips. */
export function createKeptRecording({ onChange, ttlMs = KEPT_RECORDING_TTL_MS }: {
  onChange: (available: boolean) => void;
  ttlMs?: number;
}): KeptRecording {
  let held: RecordingJob | null = null;
  let spare = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const clear = () => {
    clearTimeout(timer);
    if (!held) return;
    held = null;
    onChange(false);
  };

  return {
    keep(job, { transcribed = false } = {}) {
      clearTimeout(timer);
      const had = held !== null;
      held = job;
      spare = transcribed;
      timer = setTimeout(clear, ttlMs);
      (timer as any)?.unref?.(); // Node only (tests): do not hold the process open
      if (!had) onChange(true);
    },
    get: () => held,
    replace(job) {
      if (held) held = job;
    },
    isOnlyCopy: () => held !== null && !spare,
    clear,
  };
}

export type JobOutcome =
  | { status: 'delivered' | 'copy-failed'; text: string; result: any }
  | { status: 'empty'; result: any }
  | { status: 'failed'; reason: string }
  | { status: 'not-ready' }
  /** Superseded (the safety timeout, which has already kept the audio). */
  | { status: 'stale' };

export interface JobDeps {
  kept: KeptRecording;
  isStale: () => boolean;
  isOrchestratorReady: () => boolean;
  transcribePcm: (pcm: Float32Array, sampleRate: number) => Promise<any>;
  processAudio: (audio: Uint8Array, options: { model: string; language: string }) => Promise<any>;
  copyToClipboard: (text: string) => Promise<{ success?: boolean } | undefined>;
  /** The safety timeout expired. Must make isStale() true. */
  onTimeout: (ms: number) => void;
  /** The chosen model's measured speed (registry); absent: the default assumption. */
  xRealtime?: number | null;
}

/** Transcribe and deliver. Every way out either delivers, keeps, or heard nothing. */
export async function runRecordingJob(job: RecordingJob, deps: JobDeps): Promise<JobOutcome> {
  const { kept, isStale } = deps;
  const limit = safetyTimeoutMs(job.durationSec, deps.xRealtime);
  const timer = setTimeout(() => {
    if (isStale()) return;
    kept.keep(job);
    deps.onTimeout(limit);
  }, limit);

  try {
    let result: any;
    if (job.pcm) {
      if (!deps.isOrchestratorReady()) {
        kept.keep(job);
        return { status: 'not-ready' };
      }
      const rate = job.sampleRate ?? 16000;
      result = await deps.transcribePcm(expendableCopy(job.pcm), rate);
      if (isStale()) return { status: 'stale' };
      // Retry ONCE on an empty result for clearly-real audio. Targets the
      // intermittent warm-worker blank; the worker also resets its scratch
      // cache before each call.
      if (!result.text?.trim()) {
        console.warn('CaptureApp: empty result for real audio — retrying once');
        result = await deps.transcribePcm(expendableCopy(job.pcm), rate);
      }
      // After the retry check: a lone "um" is not a blank decode. (The engine path is cleaned in main.)
      if (result.text) result = { ...result, text: removeFillers(result.text) };
    } else {
      result = await deps.processAudio(job.webm!, { model: job.plan.modelId, language: job.language });
    }
    if (isStale()) return { status: 'stale' };

    if (result.success === false) {
      kept.keep(job);
      return { status: 'failed', reason: String(result.error ?? 'transcription failed') };
    }
    if (!result.text?.trim()) return { status: 'empty', result };

    const copied = await deps.copyToClipboard(result.text);
    if (copied?.success) {
      // Only its own: another recording's failed audio is still waiting.
      if (kept.get() === job) kept.clear();
      return { status: 'delivered', text: result.text, result };
    }
    // This one's text reaches the popup; another recording's only copy stays.
    if (kept.get() === job || !kept.isOnlyCopy()) kept.keep(job, { transcribed: true });
    return { status: 'copy-failed', text: result.text, result };
  } catch (error: any) {
    if (isStale()) return { status: 'stale' };
    kept.keep(job);
    return { status: 'failed', reason: String(error?.message ?? error) };
  } finally {
    clearTimeout(timer);
  }
}

export function canRetry(busy: { recording: boolean; starting: boolean; processing: boolean }): boolean {
  return !busy.recording && !busy.starting && !busy.processing;
}

/**
 * "Release the GPU worker", held back while a recording is in flight: tearing it
 * down mid-recording took the recording with it (CW-04).
 */
export function createDeferredDispose(options: {
  isBusy: () => boolean;
  isLoading: () => boolean;
  stillWantsGpu: () => boolean;
  dispose: () => void;
}) {
  let pending = false;
  const apply = () => {
    // Never tear down a download in progress: nothing resumes it, so switching
    // engines at 58% would throw away every byte fetched so far.
    if (options.isLoading()) {
      console.warn('CaptureApp: ignoring dispose — model download in flight, letting it finish');
      return;
    }
    options.dispose();
  };
  return {
    request() {
      if (options.isBusy()) {
        console.warn('CaptureApp: dispose requested mid-recording — deferring until it is finished');
        pending = true;
        return;
      }
      apply();
    },
    /** Call whenever a recording or its processing has finished. */
    flush() {
      if (!pending || options.isBusy()) return;
      pending = false;
      if (!options.stillWantsGpu()) apply();
    },
  };
}

/** Below this, a lost mic aborts: there is nothing worth transcribing. */
export const SALVAGE_MIN_SECONDS = 2;

export function shouldSalvage(capturedSec: number): boolean {
  return capturedSec > SALVAGE_MIN_SECONDS;
}

/** Why a recording came back empty: muted for over 20% of it, or really no speech. */
export function emptyReason(mutedMs: number, durationSec: number): 'muted' | 'no-speech' {
  return durationSec > 0 && mutedMs > durationSec * 200 ? 'muted' : 'no-speech';
}
