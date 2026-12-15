/**
 * Decides when a live chunk is due and where it starts and ends (plan §3c).
 *
 * Pure: no timers, no I/O. The cut is snapped to the quietest frame by
 * analysing a COPY-FREE read of the audio; the audio handed to the engine is
 * never filtered or changed (raw-PCM rule). `quietestCutS` never mutates its input.
 */
import type { LiveConfig } from './live-config';

export interface ChunkSpec {
  seq: number;
  /** Start of the audio to send (s). Earlier than the previous cut by the overlap in timestamps mode. */
  fromS: number;
  /** End of the audio to send (s); this is the cut. */
  toS: number;
  /** First second this chunk is responsible for: the previous cut. */
  commitFromS: number;
  final: boolean;
}

export interface ChunkerState {
  /** Next sequence number. */
  seq: number;
  /** Previous cut (s); everything before it has been handed out. */
  boundaryS: number;
  inFlight: boolean;
}

export type ReadRaw = (fromS: number, toS: number) => { pcm: Float32Array; rate: number };

const EPS = 1e-9;

export function initialChunker(): ChunkerState {
  return { seq: 0, boundaryS: 0, inFlight: false };
}

/**
 * Offset (seconds from the start of `win`) of the best cut: the centre of the
 * quietest frame (lowest energy; the latest frame wins ties). If that is the
 * last frame the cut is the end of the analysed frames, so flat or rising
 * energy cuts at the target. Never mutates `win`.
 */
export function quietestCutS(win: Float32Array, rate: number, frameMs: number): number {
  if (!win || win.length === 0 || !(rate > 0)) return 0;
  const frameLen = Math.max(1, Math.round((rate * frameMs) / 1000));
  const n = Math.floor(win.length / frameLen);
  if (n === 0) return win.length / rate;
  let best = -1;
  let bestEnergy = Infinity;
  for (let i = 0; i < n; i++) {
    let e = 0;
    const base = i * frameLen;
    for (let j = 0; j < frameLen; j++) {
      const v = win[base + j];
      e += v * v;
    }
    if (e <= bestEnergy) {
      bestEnergy = e;
      best = i;
    }
  }
  return best === n - 1 ? (n * frameLen) / rate : ((best + 0.5) * frameLen) / rate;
}

function specFor(s: ChunkerState, cfg: LiveConfig, toS: number, final: boolean): { chunk: ChunkSpec; state: ChunkerState } {
  const fromS = cfg.mode === 'timestamps' ? Math.max(0, s.boundaryS - cfg.overlapS) : s.boundaryS;
  return {
    chunk: { seq: s.seq, fromS, toS, commitFromS: s.boundaryS, final },
    state: { seq: s.seq + 1, boundaryS: toS, inFlight: true },
  };
}

/** A chunk if one is due and none is in flight; otherwise `{chunk: null}` with the state unchanged. */
export function nextChunk(
  s: ChunkerState,
  capturedS: number,
  cfg: LiveConfig,
  readRaw: ReadRaw,
): { chunk: ChunkSpec | null; state: ChunkerState } {
  if (cfg.mode === 'none' || s.inFlight) return { chunk: null, state: s };
  const pending = capturedS - s.boundaryS;
  if (!(pending >= cfg.chunkS - EPS)) return { chunk: null, state: s };

  // Coalesce: take everything pending, up to the max chunk, where the cut is forced.
  const forcedAt = s.boundaryS + cfg.maxChunkS;
  if (pending >= cfg.maxChunkS - EPS) return specFor(s, cfg, forcedAt, false);

  const target = capturedS;
  const winFrom = Math.max(s.boundaryS, target - cfg.snapS);
  let cut = target;
  try {
    const { pcm, rate } = readRaw(winFrom, target);
    cut = winFrom + quietestCutS(pcm, rate, cfg.frameMs);
  } catch {
    cut = target;
  }
  if (!(cut > s.boundaryS) || cut > target) cut = target;
  return specFor(s, cfg, cut, false);
}

/**
 * The next chunk to run once capture has stopped and nothing is in flight.
 * Takes the pending audio; a tail longer than `maxChunkS` comes out as several
 * chunks (`final` is true only on the last). A tail under `minFinalS` yields none.
 */
export function finalChunk(
  s: ChunkerState,
  capturedS: number,
  cfg: LiveConfig,
): { chunk: ChunkSpec | null; state: ChunkerState } {
  const pending = capturedS - s.boundaryS;
  if (!(pending >= cfg.minFinalS - EPS) || !(pending > 0)) return { chunk: null, state: s };
  if (pending > cfg.maxChunkS) return specFor(s, cfg, s.boundaryS + cfg.maxChunkS, false);
  return specFor(s, cfg, capturedS, true);
}

export function chunkSettled(s: ChunkerState): ChunkerState {
  return { ...s, inFlight: false };
}
