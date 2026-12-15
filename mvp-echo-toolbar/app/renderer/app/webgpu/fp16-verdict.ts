/**
 * "This machine advertises shader-f16 and still cannot run the fp16 encoder."
 *
 * The expensive verdict: it moves the machine to a 2.4GB download. So it takes
 * two consecutive capability failures, and it is held in memory for this session
 * only. It is never persisted: the next launch tries fp16 again.
 *
 * What IS persisted is the opposite fact: fp16 has loaded here. A "capability"
 * failure can still be full VRAM, a damaged file or another GPU fault, and on a
 * machine that has run fp16 those are likelier than the GPU losing the ability.
 * So the marker blocks the verdict. It only ever blocks; it never causes one.
 *
 * The way out, for a real breakage such as a driver update: what would have been
 * a verdict is counted, at most once per FP16_RETIRE_SPACING_MS, across
 * launches or within one long session. On the FP16_STRIKES_TO_RETIRE'th such
 * occasion with no fp16 load in between, the marker is removed and the verdict
 * stands. Timeouts, transport and unknown failures never count.
 */
import type { FailureKind } from './failure-kind';

export const FP16_STRIKES_TO_CONDEMN = 2;

export const FP16_MARKER_KEY = 'mvp-echo:fp16-loaded';
export const FP16_STRIKES_TO_RETIRE = 3;
export const FP16_RETIRE_SPACING_MS = 12 * 60 * 60 * 1000;

type MarkerStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

interface Marker { occasions: number; lastAt: number }

const FRESH: Marker = { occasions: 0, lastAt: 0 };

function defaultStorage(): MarkerStorage | undefined {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
}

export function createFp16Verdict(
  storage: MarkerStorage | undefined = defaultStorage(),
  now: () => number = () => Date.now(),
) {
  let strikes = 0;
  let broken = false;
  /** Used when storage cannot be written: a load this session still counts. */
  let unsaved: Marker | null = null;

  const write = (marker: Marker): void => {
    try {
      if (!storage) throw new Error('no storage');
      storage.setItem(FP16_MARKER_KEY, JSON.stringify(marker));
      unsaved = null;
    } catch {
      unsaved = marker;
    }
  };

  /** Null: nothing says fp16 has loaded here. */
  const read = (): Marker | null => {
    if (unsaved) return unsaved;
    let raw: string | null = null;
    try {
      raw = storage?.getItem(FP16_MARKER_KEY) ?? null;
    } catch {
      return null;
    }
    if (raw === null) return null;
    try {
      const { occasions, lastAt } = JSON.parse(raw);
      if (Number.isFinite(occasions) && Number.isFinite(lastAt)) return { occasions, lastAt };
    } catch { /* damaged: the marker's presence is the fact that matters */ }
    return { ...FRESH };
  };

  const retire = (): void => {
    unsaved = null;
    try { storage?.removeItem(FP16_MARKER_KEY); } catch { /* this session's verdict still stands */ }
  };

  /** @returns true when the marker no longer stands in the verdict's way. */
  const verdictAllowed = (): boolean => {
    const marker = read();
    if (!marker) return true;
    const at = now();
    let { occasions, lastAt } = marker;
    if (occasions === 0 || at - lastAt >= FP16_RETIRE_SPACING_MS) {
      occasions += 1;
      lastAt = at;
    } else if (at < lastAt) {
      lastAt = at; // the clock moved back: wait a full spacing from here
    }
    if (occasions >= FP16_STRIKES_TO_RETIRE) {
      retire();
      console.warn('[Fp16Verdict] fp16 kept failing on separate occasions — forgetting that it once loaded here');
      return true;
    }
    write({ occasions, lastAt });
    console.warn(`[Fp16Verdict] fp16 has loaded here before — staying on it (occasion ${occasions} of ${FP16_STRIKES_TO_RETIRE})`);
    return false;
  };

  return {
    isBroken: (): boolean => broken,
    /** @returns true when this failure condemned fp16. */
    noteFailure(quant: string, kind: FailureKind): boolean {
      if (quant !== 'fp16' || kind === 'cancelled') return false;
      if (kind !== 'capability') {
        strikes = 0;
        return false;
      }
      if (++strikes < FP16_STRIKES_TO_CONDEMN) return false;
      strikes = 0;
      if (!verdictAllowed()) return false;
      broken = true;
      return true;
    },
    noteSuccess(quant: string): void {
      if (quant !== 'fp16') return;
      strikes = 0;
      broken = false;
      write({ ...FRESH });
    },
  };
}
