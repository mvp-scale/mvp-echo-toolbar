/**
 * What the user sees and hears in every state: the one mapping the tray, the
 * tooltip and the cues are derived from. test/f-state-signals.test.mjs has one
 * row per state and fails on an empty cell.
 *
 * Tooltips with no `detail` are tray-manager.js STATES.
 *
 * Pure: no React, DOM or Electron.
 */
import type { EngineStateRecord } from './capture-plan';

export type TrayName =
  | 'ready' | 'starting' | 'recording' | 'processing' | 'done' | 'error'
  | 'downloading' | 'loading' | 'failed' | 'unavailable' | 'empty';

/**
 * Every cue always plays at its fixed level. The dictation itself has exactly two
 * sounds, the same in recorded and live mode: 'live' (the rising start chirp) and
 * 'done' (the ding, at delivery). The rest are warnings and notices.
 */
export type CueName = 'live' | 'done' | 'countdown' | 'warn' | 'refused' | 'nothing';

export interface Signal {
  readonly tray: TrayName;
  readonly detail?: string;
  readonly cue: CueName | null;
  /** Shown for this long, then back to the baseline. Absent: until replaced. */
  readonly flashMs?: number;
}

/**
 * What the tray shows when nothing transient is happening.
 * `pressRetries`: false once a hotkey press would no longer load the model.
 */
export function baselineSignal(state: EngineStateRecord | null, pressRetries = true): Signal {
  if (!state) return { tray: 'starting', cue: null };
  // CPU and server engines load nothing: there is nothing to wait for.
  if (state.engine !== 'webgpu' || state.status === 'ready') return { tray: 'ready', cue: null };
  if (state.status === 'unusable' || state.gpu === 'unusable') return { tray: 'unavailable', cue: null };
  if (state.status === 'failed') {
    const what = state.failure?.kind === 'transport' ? 'Could not get the GPU model' : 'GPU model failed to load';
    const how = pressRetries ? 'press the hotkey' : 'select GPU again in Settings';
    return { tray: 'failed', detail: `${what}: ${how} to retry`, cue: null };
  }
  if (state.status === 'downloading') {
    return { tray: 'downloading', detail: `${state.progress?.pct ?? 0}%`, cue: null };
  }
  return { tray: 'loading', cue: null };
}

/** The hotkey was pressed and the chosen engine cannot record yet. */
export function refusalSignal(state: EngineStateRecord | null, pressRetries = true): Signal {
  const base = baselineSignal(state, pressRetries);
  const say = (tray: TrayName, detail: string): Signal => ({ tray, detail, cue: 'refused', flashMs: 4000 });
  switch (base.tray) {
    case 'unavailable':
      return say('unavailable', 'Not recording: GPU unavailable. Choose CPU in Settings');
    case 'failed':
      return say('failed', `Not recording: GPU model failed. ${
        pressRetries ? 'Press again shortly' : 'Select GPU again in Settings'} to retry, or choose CPU`);
    case 'downloading':
      return say('downloading', `${base.detail} - not recording yet`);
    default:
      return say('loading', 'Not recording: GPU model is still loading');
  }
}

/** A press needs the GPU model that is not loaded: nothing is recorded while main swaps it in. */
export function swapSignal(): Signal {
  return { tray: 'loading', detail: 'Switching GPU model: not recording yet, press again shortly', cue: 'refused', flashMs: 4000 };
}

/** Main could not swap the model in (anything but "busy, try again"). */
export function swapRefusedSignal(reason: string | undefined): Signal {
  const text = String(reason || 'the model is not available').slice(0, 90);
  return { tray: 'error', detail: `GPU model not switched: ${text}`, cue: 'warn', flashMs: 6000 };
}

const problem = (detail: string, flashMs = 6000): Signal => ({ tray: 'error', detail, cue: 'warn', flashMs });
const KEPT = 'Recording kept: right-click to retry';

export const EVENT_SIGNALS = {
  recording: { tray: 'recording', cue: null },
  micLive: { tray: 'recording', cue: 'live' },
  countdownWarning: { tray: 'recording', cue: 'countdown' },
  processing: { tray: 'processing', cue: null },
  delivered: { tray: 'done', cue: 'done', flashMs: 3000 },
  nothingHeard: { tray: 'empty', cue: 'nothing', flashMs: 3000 },
  busyProcessing: { tray: 'processing', detail: 'Still working: press again when it is done', cue: 'refused' },
  // Silent: the mic is opening, and a sound now would land in the recording.
  busyStarting: { tray: 'recording', detail: 'Microphone still starting: press ignored', cue: null },
  retryNeedsGpu: { tray: 'loading', detail: 'Loading the GPU model: retry again shortly', cue: 'refused', flashMs: 4000 },
  retryGpuNotLoading: { tray: 'error', detail: 'GPU model not loaded: wait a few seconds, then retry', cue: 'refused', flashMs: 4000 },
  retryGpuExhausted: { tray: 'error', detail: 'GPU model not loaded: select GPU again in Settings, then retry', cue: 'refused', flashMs: 4000 },
  retryGpuUnavailable: { tray: 'unavailable', detail: 'Cannot retry: GPU unavailable', cue: 'refused', flashMs: 4000 },
  retryNeedsGpuSelected: { tray: 'error', detail: 'Switch back to GPU to retry', cue: 'refused', flashMs: 4000 },
  copyFailed: problem('Copy failed: open the popup to copy the text'),
  micMuted: problem('Microphone was muted: nothing transcribed'),
  transcriptionFailed: problem(`Transcription failed. ${KEPT}`, 8000),
  timedOut: problem(`Timed out. ${KEPT}`, 8000),
  gpuGoneAtStop: problem(`GPU model not loaded. ${KEPT}`, 8000),
  stopTimedOut: problem('Could not finish the recording: press the hotkey again'),
  startTimedOut: problem('Microphone did not start: press the hotkey again'),
  micLost: problem('Microphone disconnected: recording lost'),
  micSalvaged: { tray: 'processing', detail: 'Mic disconnected: transcribing what was captured', cue: 'warn' },
  micHeld: problem(`Mic disconnected. ${KEPT}`, 8000),
  micSilent: problem('Microphone sent no audio: press the hotkey again'),
  noAudio: problem('No audio captured: press the hotkey again'),
} satisfies Record<string, Signal>;

/** The mic-muted signal while still recording: no flash, so the tray does not fall back to Ready. */
export const MIC_MUTED_WAITING: Signal = {
  ...EVENT_SIGNALS.micMuted, detail: 'Microphone is muted: unmute to talk', flashMs: undefined,
};

/**
 * Live transcribe (plan 3c). Kept apart from EVENT_SIGNALS: test/f-state-signals
 * asserts one matrix row per event signal, and live adds states, not rows there.
 * test/live-renderer.test.mjs checks each of these the same way (tray state,
 * tooltip length, no false "Ready").
 */
export const LIVE_SIGNALS = {
  recording: { tray: 'recording', detail: 'Live transcribe: press the live hotkey again to stop', cue: null },
  noPreview: {
    tray: 'recording',
    detail: 'No live preview for this model: the text comes when you stop',
    cue: null,
  },
  /** A dictation press while live runs. Live continues. */
  busyLive: { tray: 'recording', detail: 'Live transcribe is running: stop it first', cue: 'refused' },
  /** A live press while a dictation is being recorded. */
  blockedByDictation: { tray: 'recording', detail: 'Dictation is recording: stop it before starting live', cue: 'refused' },
  partlyFailed: problem('Live: part of the speech was not transcribed. The rest is copied', 8000),
} satisfies Record<string, Signal>;

/** The live session ended itself: said once, with the reason main or the loader gave. */
export function liveStoppedSignal(reason: string): Signal {
  const text = String(reason || 'the model is not available').slice(0, 90);
  return problem(`Live stopped: ${text}`, 8000);
}

/** Live is refused before it starts (e.g. the model cannot do short offline calls). */
export function liveRefusedSignal(reason: string | undefined): Signal {
  const text = String(reason || 'this model cannot run live').slice(0, 90);
  return { tray: 'error', detail: `Live not available: ${text}`, cue: 'refused', flashMs: 5000 };
}

/** The popup banner for the live hotkey, or null while it works or is off on purpose. */
export function liveHotkeyBanner(
  status: { label: string; registered: boolean; reason?: string | null } | null,
): string | null {
  if (!status || status.registered || status.reason) return null;
  return `Live hotkey ${status.label} is not working. Another app may be using it. Dictation is not affected.`;
}

/** A kept GPU recording was retried while its model is not loaded. */
export function retryRefusal(
  state: { engine: string; status?: string; gpu?: string } | null,
  /** Is a load really under way, now that the retry has asked for one? */
  loading: boolean,
  pressRetries = true,
): Signal {
  // Only a GPU selection loads the model, so otherwise waiting would not help.
  if (state?.engine !== 'webgpu') return EVENT_SIGNALS.retryNeedsGpuSelected;
  if (state.status === 'unusable' || state.gpu === 'unusable') return EVENT_SIGNALS.retryGpuUnavailable;
  if (loading || state.status === 'downloading') return EVENT_SIGNALS.retryNeedsGpu;
  // Waiting only helps while a retry is still allowed to start a load.
  return pressRetries ? EVENT_SIGNALS.retryGpuNotLoading : EVENT_SIGNALS.retryGpuExhausted;
}

/** By the DOMException name only. Raw error text is never shown. */
export function micErrorSignal(error: unknown): Signal {
  switch ((error as { name?: string } | null)?.name) {
    case 'DeadlineError':
      return EVENT_SIGNALS.startTimedOut;
    case 'AudioInterruptedError':
      return problem('Not recording: the system interrupted audio. Press the hotkey to try again');
    case 'NotAllowedError':
    case 'SecurityError':
      return problem('Microphone blocked: check Windows privacy settings');
    case 'NotFoundError':
    case 'OverconstrainedError':
      return problem('No microphone found');
    case 'NotReadableError':
    case 'AbortError':
      return problem('Microphone is busy or unavailable');
    default:
      return problem('Could not start the microphone');
  }
}

/** The popup banner, or null while the hotkey works. */
export function hotkeyBanner(status: { label: string; registered: boolean } | null): string | null {
  if (!status || status.registered) return null;
  return `Hotkey ${status.label} is not working. Another app may be using it. Close that app, then start MVP-Echo again.`;
}

export function formatCountdown(remaining: number): string {
  const s = Math.max(0, remaining);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}
