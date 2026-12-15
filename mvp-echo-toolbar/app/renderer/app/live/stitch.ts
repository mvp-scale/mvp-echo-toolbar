/**
 * Joins live chunk results into one transcript (plan §3c). Pure and immutable.
 *
 * Timestamps mode: overlapping chunks re-hear the same words; seam duplicates
 * are dropped by time and by word. Words near the cut are held back (tentative)
 * because the next chunk hears them whole. Text mode: plain join, no repair
 * (the paste rule allows no semantic changes).
 */
import { dedupeOverlappingWords, joinWords, type TimedWord } from '../webgpu/chunk-plan';
import type { ChunkSpec } from './rolling-chunker';
import type { LiveConfig, LiveMode } from './live-config';

export interface StitchState {
  /** Words that will not change, in absolute seconds. */
  committed: TimedWord[];
  committedEndS: number;
  /** Words near the last cut, to be re-heard by the next chunk. */
  tentative: TimedWord[];
  /** Plain-text part (text mode, or a timestamps chunk that came back without words). Precedes `committed`. */
  text: string;
  failedChunks: number;
}

export function initialStitch(): StitchState {
  return { committed: [], committedEndS: -Infinity, tentative: [], text: '', failedChunks: 0 };
}

function normalise(w: string): string {
  return w.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
}

/** "Hello," and "hello" are the same word at a seam. */
export function sameWord(a: string, b: string): boolean {
  const na = normalise(a);
  const nb = normalise(b);
  if (na === '' && nb === '') return a.trim() === b.trim();
  return na === nb;
}

export function mergeTimed(
  s: StitchState,
  chunk: ChunkSpec,
  chunkWords: TimedWord[],
  cfg: Pick<LiveConfig, 'holdbackS' | 'seamTolS'>,
): StitchState {
  if (!chunkWords || chunkWords.length === 0) return s;

  // Chunk-relative times -> absolute.
  const abs = chunkWords.map((w) => ({
    text: w.text,
    start_time: w.start_time + chunk.fromS,
    end_time: w.end_time + chunk.fromS,
  }));

  // Drop what is already committed.
  const floor = s.committedEndS - cfg.seamTolS;
  const fresh = abs.filter((w) => w.start_time >= floor);
  const last = s.committed[s.committed.length - 1];
  if (last && fresh.length > 0) {
    const first = fresh[0];
    if (sameWord(first.text, last.text) && first.start_time < last.end_time + cfg.seamTolS) fresh.shift();
  }

  // Commit the prefix that ends before the hold-back line; the final chunk commits all.
  const limit = chunk.toS - cfg.holdbackS;
  let cut = 0;
  if (chunk.final) cut = fresh.length;
  else while (cut < fresh.length && fresh[cut].end_time <= limit) cut++;

  const newlyCommitted = fresh.slice(0, cut);
  const committedEndS = newlyCommitted.reduce((m, w) => Math.max(m, w.end_time), s.committedEndS);
  return {
    ...s,
    committed: s.committed.concat(newlyCommitted),
    committedEndS,
    tentative: fresh.slice(cut),
  };
}

export function mergeText(s: StitchState, chunkText: string): StitchState {
  const t = (chunkText ?? '').trim();
  if (!t) return s;
  // Words already held (a mixed session) are folded into the text first so order is kept.
  const held = s.committed.concat(s.tentative);
  const before = held.length ? [s.text, joinWords(dedupeOverlappingWords(s.committed)), joinWords(s.tentative)] : [s.text];
  const text = [...before.filter(Boolean), t].join(' ');
  const committedEndS = held.reduce((m, w) => Math.max(m, w.end_time), s.committedEndS);
  return { ...s, committed: [], tentative: [], text, committedEndS };
}

/** A failed chunk is a gap. Tentative words will not be re-heard now, so they are kept as they are. */
export function markFailed(s: StitchState, _chunk: ChunkSpec): StitchState {
  return {
    ...s,
    committed: s.committed.concat(s.tentative),
    committedEndS: s.tentative.reduce((m, w) => Math.max(m, w.end_time), s.committedEndS),
    tentative: [],
    failedChunks: s.failedChunks + 1,
  };
}

function committedText(s: StitchState): string {
  return [s.text, joinWords(dedupeOverlappingWords(s.committed))].filter(Boolean).join(' ');
}

export function view(s: StitchState, _mode: LiveMode): { committed: string; tentative: string } {
  return { committed: committedText(s), tentative: joinWords(s.tentative) };
}

/** Everything heard so far, held-back words included. */
export function finalText(s: StitchState, _mode: LiveMode): string {
  const v = view(s, _mode);
  return [v.committed, v.tentative].filter(Boolean).join(' ');
}
