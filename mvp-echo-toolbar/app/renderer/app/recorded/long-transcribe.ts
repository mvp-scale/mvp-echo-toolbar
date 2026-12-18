/**
 * Recorded mode's one long-audio port: every engine that takes raw 16 kHz PCM is
 * driven through here. Short audio is a single pass. Long audio is cut into
 * chunks of `chunkS` with `contextS` of read-only audio on each side, decoded one
 * at a time, or `batch` at a time where the model has a batch decoder (each window
 * starts with a fresh decoder state), and joined:
 *   - with word timestamps: a word belongs to the chunk that owns its midpoint;
 *   - without: overlapping words of neighbouring windows are matched and merged.
 * The limits are registry data, per model; nothing here knows a model.
 * Pure: the decode is injected. Audio is sliced, never filtered.
 */

/** A word and when it was said, in seconds from the start of what was decoded. */
export interface TimedWord {
  text: string;
  start_time: number;
  end_time: number;
}

export interface RecordedLimits {
  /** Audio up to this long is decoded in one call. */
  singlePassMaxS: number;
  chunkS: number;
  contextS: number;
  /** Windows the model may decode in one call; absent or 1: one at a time. */
  batch?: number;
}

/** Several windows in one call, answers in the same order. */
export type DecodeBatch = (windows: Float32Array[], o: { words: boolean }) => Promise<Array<{ text: string; words?: TimedWord[] | null }>>;

/** 16 kHz window in, text (and, when asked and possible, window-relative word times) out. Throws on failure. */
export type DecodeWindow = (window: Float32Array, o: { words: boolean }) => Promise<{ text: string; words?: TimedWord[] | null }>;

export const DEFAULT_LIMITS: Readonly<RecordedLimits> = { singlePassMaxS: 90, chunkS: 30, contextS: 2 };

const RATE = 16000;
/** A shorter tail is folded into the chunk before it. */
const TAIL_MIN_S = 0.16;
/** Extra context for the one retry of a window that had sound and came back empty. */
const RETRY_EXTRA_S = 1;
/** How many words at each side of a seam are compared. */
const SEAM_WORDS = 24;
const SOUND_RMS = 0.005;

export interface RecordedWindow {
  /** Audio sent to the decoder. */
  fromS: number;
  toS: number;
  /** The span whose words this window owns. */
  lo: number;
  hi: number;
}

function usable(l: RecordedLimits | null | undefined): RecordedLimits {
  const positive = (v: unknown, fallback: number) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : fallback);
  const contextS = typeof l?.contextS === 'number' && l.contextS >= 0 ? l.contextS : DEFAULT_LIMITS.contextS;
  return {
    singlePassMaxS: positive(l?.singlePassMaxS, DEFAULT_LIMITS.singlePassMaxS),
    chunkS: positive(l?.chunkS, DEFAULT_LIMITS.chunkS),
    contextS,
    batch: Math.floor(positive(l?.batch, 1)),
  };
}

export function planRecordedWindows(durationS: number, limits: RecordedLimits): RecordedWindow[] {
  const { chunkS, contextS } = limits;
  const starts: number[] = [];
  for (let c = 0; c < durationS; c += chunkS) starts.push(c);
  if (starts.length > 1 && durationS - starts[starts.length - 1] < TAIL_MIN_S) starts.pop();
  return starts.map((c, i) => {
    const last = i === starts.length - 1;
    return {
      fromS: Math.max(0, c - contextS),
      toS: last ? durationS : Math.min(durationS, c + chunkS + contextS),
      lo: i === 0 ? -Infinity : c,
      hi: last ? Infinity : c + chunkS,
    };
  });
}

const norm = (w: string): string => w.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
const split = (s: string): string[] => String(s ?? '').split(/\s+/).filter(Boolean);

/** Longest run of equal words: [start in a, start in b, length]. */
function longestRun(a: string[], b: string[]): [number, number, number] {
  let best: [number, number, number] = [0, 0, 0];
  const row = new Array<number>(b.length + 1).fill(0);
  for (let i = 1; i <= a.length; i++) {
    for (let j = b.length; j >= 1; j--) {
      row[j] = a[i - 1] !== '' && a[i - 1] === b[j - 1] ? row[j - 1] + 1 : 0;
      if (row[j] > best[2]) best = [i - row[j], j - row[j], row[j]];
    }
  }
  return best;
}

/** Index pairs of a longest common subsequence. */
function commonPairs(a: string[], b: string[]): Array<[number, number]> {
  const len = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      len[i][j] = a[i] !== '' && a[i] === b[j] ? len[i + 1][j + 1] + 1 : Math.max(len[i + 1][j], len[i][j + 1]);
    }
  }
  const out: Array<[number, number]> = [];
  for (let i = 0, j = 0; i < a.length && j < b.length;) {
    if (a[i] !== '' && a[i] === b[j]) { out.push([i, j]); i++; j++; } else if (len[i + 1][j] >= len[i][j + 1]) i++;
    else j++;
  }
  return out;
}

/**
 * Join two texts whose audio overlaps. The words of the first are kept up to and
 * including the matched ones, the second continues after them. No credible match:
 * both are kept whole (a repeated word is better than a lost one).
 */
export function mergeByText(a: string, b: string): string {
  const left = split(a);
  const right = split(b);
  if (!left.length || !right.length) return [...left, ...right].join(' ');
  const offset = Math.max(0, left.length - SEAM_WORDS);
  const tail = left.slice(offset).map(norm);
  const head = right.slice(0, SEAM_WORDS).map(norm);
  const [i, j, n] = longestRun(tail, head);
  if (n >= 2 || (n === 1 && i === tail.length - 1 && j === 0)) {
    return [...left.slice(0, offset + i + n), ...right.slice(j + n)].join(' ');
  }
  const pairs = commonPairs(tail, head);
  if (pairs.length >= 3) {
    const [pi, pj] = pairs[pairs.length >> 1];
    return [...left.slice(0, offset + pi + 1), ...right.slice(pj + 1)].join(' ');
  }
  return [...left, ...right].join(' ');
}

function hasSound(pcm: Float32Array): boolean {
  const frame = RATE / 10;
  for (let i = 0; i < pcm.length; i += frame) {
    const end = Math.min(pcm.length, i + frame);
    let sum = 0;
    for (let j = i; j < end; j++) sum += pcm[j] * pcm[j];
    if (Math.sqrt(sum / (end - i)) > SOUND_RMS) return true;
  }
  return false;
}

interface Heard { window: RecordedWindow; offsetS: number; text: string; words: TimedWord[] | null }

async function windowed(pcm: Float32Array, limits: RecordedLimits, decode: DecodeWindow, decodeBatch?: DecodeBatch): Promise<string> {
  const durationS = pcm.length / RATE;
  // A copy every time: a decoder may transfer (detach) what it is given.
  const cut = (fromS: number, toS: number) => pcm.slice(Math.round(fromS * RATE), Math.round(toS * RATE));
  const heard: Heard[] = [];
  const windows = planRecordedWindows(durationS, limits);
  const size = decodeBatch ? limits.batch ?? 1 : 1;
  let group: Awaited<ReturnType<DecodeBatch>> = [];
  for (const [i, w] of windows.entries()) {
    if (size > 1 && i % size === 0) {
      // A batch that fails as a whole is decoded window by window below.
      group = await decodeBatch!(windows.slice(i, i + size).map((x) => cut(x.fromS, x.toS)), { words: true }).catch(() => []);
    }
    let fromS = w.fromS;
    let r = (size > 1 ? group[i % size] : undefined) ?? await decode(cut(fromS, w.toS), { words: true });
    const own = cut(Math.max(0, w.lo), Math.min(durationS, w.hi));
    if (!String(r.text ?? '').trim() && hasSound(own)) {
      fromS = Math.max(0, w.fromS - RETRY_EXTRA_S);
      r = await decode(cut(fromS, Math.min(durationS, w.toS + RETRY_EXTRA_S)), { words: true });
    }
    const words = Array.isArray(r.words) && r.words.length ? r.words : null;
    heard.push({ window: w, offsetS: fromS, text: String(r.text ?? '').trim(), words });
  }
  // Timed only when every window that said something timed it; otherwise all are joined as text.
  if (heard.every((h) => !h.text || h.words)) {
    const out: string[] = [];
    for (const h of heard) {
      for (const word of h.words ?? []) {
        const mid = h.offsetS + (word.start_time + word.end_time) / 2;
        if (mid >= h.window.lo && mid < h.window.hi) out.push(word.text.trim());
      }
    }
    return out.filter(Boolean).join(' ');
  }
  return heard.reduce((text, h) => mergeByText(text, h.text), '');
}

export async function transcribeLong(
  pcm16k: Float32Array,
  limits: RecordedLimits | null,
  decode: DecodeWindow,
  decodeBatch?: DecodeBatch,
): Promise<{ text: string }> {
  const l = usable(limits);
  const durationS = pcm16k.length / RATE;
  if (durationS <= l.singlePassMaxS) {
    const r = await decode(pcm16k.slice(), { words: false });
    const text = String(r.text ?? '').trim();
    // Some engines answer long one-shot audio with nothing at all: cut it up instead.
    if (text || durationS <= l.chunkS + 2 * l.contextS || !hasSound(pcm16k)) return { text };
  }
  return { text: await windowed(pcm16k, l, decode, decodeBatch) };
}
