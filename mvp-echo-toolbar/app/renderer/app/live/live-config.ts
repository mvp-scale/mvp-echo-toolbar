/**
 * Live transcribe constants. Pure data and one selector; no React, DOM, Electron or I/O.
 * Timing is the lab's (segmenter.js / answers7.md): re-decode the open buffer every 300 ms,
 * commit after 600 ms of quiet, soft cap 12 s (cut at the last quiet gap), hard cap 28 s.
 */
import type { EmitPreset } from './local-agreement';

/** `buffered`: offline model, the open utterance is decoded again and again.
 *  `stream`: the model streams natively and is fed only new audio.
 *  `none`: the model cannot be called while recording; record, transcribe once at stop. */
export type LiveMode = 'buffered' | 'stream' | 'none';

export interface LiveConfig {
  mode: LiveMode;
  emit: EmitPreset;
  /** New audio needed before the next decode (s). */
  stepS: number;
  /** The open buffer is not decoded before it is this long (s). */
  minDecodeS: number;
  /** Quiet after speech that ends the utterance (s). */
  silenceS: number;
  /** From this length the buffer is cut at its last quiet gap (s). */
  softCapS: number;
  /** A buffer never grows past this (s). */
  hardCapS: number;
  /** Silence kept in front of the first speech (s). */
  preRollS: number;
  /** A VAD frame at or above this probability starts speech. */
  speechProb: number;
  /**
   * Once speaking, only a frame below this probability is quiet (hysteresis, as ricky0123/vad's
   * positive/negativeSpeechThreshold, ISC; 0.15 below the entry, Silero's own convention).
   */
  speechExitProb: number;
  /** A tail shorter than this at stop is not worth a call (s). */
  minFinalS: number;
}

/** Same limits as batch dictation (CaptureApp): auto-stop and the warning cue before it. */
export const LIVE_MAX_S = 590;
export const LIVE_WARN_S = 540;

const COMMON = { minDecodeS: 0.4, silenceS: 0.6, softCapS: 12, hardCapS: 28, preRollS: 0.5, speechProb: 0.5, speechExitProb: 0.35, minFinalS: 0.3 } as const;

const STEP_S = { webgpu: 0.3, local: 0.3, remote: 0.6 } as const;
/** A streaming model's own text trails the audio by about a second. */
const STREAM = { stepS: 0.56, silenceS: 1.0 } as const;

export function liveConfigFor(
  engine: 'webgpu' | 'local' | 'remote',
  o: { none?: boolean; streaming?: boolean; emit?: string } = {},
): LiveConfig {
  const sentence = o.emit === 'sentence';
  if (o.streaming) {
    return { ...COMMON, ...STREAM, mode: 'stream', emit: sentence ? 'sentence' : 'raw' };
  }
  return { ...COMMON, mode: o.none ? 'none' : 'buffered', emit: sentence ? 'sentence' : 'balanced', stepS: STEP_S[engine] };
}
