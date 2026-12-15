/**
 * One door for the cues, so the quieter notices never pile up on each other or
 * on a cue still playing.
 *
 * Only the notices are ever dropped. The older cues are never dropped: the
 * completion bell means "it is on your clipboard" and must not be lost to a
 * warning that happens to be ringing.
 */
import type { CueName } from '../state-signal';

const DROPPABLE: ReadonlySet<CueName> = new Set<CueName>(['refused', 'nothing']);

/** `play` returns false when the user's settings silenced it. */
export type CueSounds = Record<CueName, { ms: number; play: () => boolean | void }>;

export function createCuePlayer(sounds: CueSounds, now: () => number = () => Date.now()) {
  let busyUntil = 0;
  return (name: CueName | null): void => {
    if (!name) return;
    const t = now();
    if (DROPPABLE.has(name) && t < busyUntil) return;
    // A silenced cue takes up no time: it must not get a later notice dropped.
    if (sounds[name].play() === false) return;
    busyUntil = Math.max(busyUntil, t + sounds[name].ms);
  };
}
