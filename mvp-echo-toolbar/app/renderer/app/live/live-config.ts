/**
 * Live transcribe constants (plan §3c). Pure data and one selector; no React,
 * DOM, Electron or I/O. All numbers are assumptions until the P4 timing run.
 */

/** `timestamps`: the engine returns timed words, so chunks overlap and are de-duplicated.
 *  `text`: plain text per chunk, no overlap.
 *  `none`: the model cannot do short offline calls usefully; record, transcribe once at stop. */
export type LiveMode = 'timestamps' | 'text' | 'none';

export interface LiveConfig {
  mode: LiveMode;
  /** New audio needed before a chunk is due (s). */
  chunkS: number;
  /** Audio re-sent from before the previous cut (s); timestamps mode only. */
  overlapS: number;
  /** Words ending within this of the cut stay tentative (s); timestamps mode only. */
  holdbackS: number;
  /** The cut may move back this far to land in the quietest frame (s). */
  snapS: number;
  /** A chunk never covers more than this (s); the cut is forced here. */
  maxChunkS: number;
  /** Timestamp jitter allowed when matching words across a seam (s). */
  seamTolS: number;
  /** A tail shorter than this at stop is not worth a call (s). */
  minFinalS: number;
  /** Frame size for the quiet-gap search (ms). */
  frameMs: number;
}

/** Same limits as batch dictation (CaptureApp): auto-stop and the warning cue before it. */
export const LIVE_MAX_S = 590;
export const LIVE_WARN_S = 540;

const COMMON = { seamTolS: 0.25, minFinalS: 0.3, frameMs: 100 } as const;

const TIMESTAMPS: LiveConfig = {
  mode: 'timestamps', chunkS: 3, overlapS: 1.0, holdbackS: 0.3, snapS: 0.8, maxChunkS: 20, ...COMMON,
};
const TEXT_LOCAL: LiveConfig = {
  mode: 'text', chunkS: 8, overlapS: 0, holdbackS: 0, snapS: 1.5, maxChunkS: 20, ...COMMON,
};
const TEXT_REMOTE: LiveConfig = {
  mode: 'text', chunkS: 6, overlapS: 0, holdbackS: 0, snapS: 1.5, maxChunkS: 20, ...COMMON,
};
/** No rolling chunks: the one call at stop covers the whole recording. */
const NONE: LiveConfig = {
  mode: 'none', chunkS: Infinity, overlapS: 0, holdbackS: 0, snapS: 0, maxChunkS: Infinity, ...COMMON,
};

/**
 * @param engine     which engine group runs the model
 * @param loaderMode what the loader declares it supports; overrides the engine default
 */
export function liveConfigFor(engine: 'webgpu' | 'local' | 'remote', loaderMode?: LiveMode): LiveConfig {
  const mode: LiveMode = loaderMode ?? (engine === 'webgpu' ? 'timestamps' : 'text');
  if (mode === 'none') return { ...NONE };
  if (mode === 'timestamps') return { ...TIMESTAMPS };
  return { ...(engine === 'local' ? TEXT_LOCAL : TEXT_REMOTE) };
}
