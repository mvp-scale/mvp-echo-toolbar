/**
 * The user's volume and mute for the cues, saved by main in app-config.json
 * (`soundVolume` 0-100, `soundMuted`).
 *
 * Optional cues are the done sound and the countdown warning (the popup also
 * counts down). Every other cue is essential: it can be the only sign that the
 * mic is live or that something failed. Mute silences the optional ones only.
 * Volume scales every cue, but takes an essential one no lower than
 * ESSENTIAL_MIN_VOLUME.
 *
 * This module keeps itself up to date, so playing stays synchronous: it asks
 * once as the page loads and takes main's push after each save. Until it hears
 * otherwise the cues sound as they always have.
 */
/** The lowest level Settings offers. */
const ESSENTIAL_MIN_VOLUME = 25;

let volume = 100;
let muted = false;

function apply(settings: unknown): boolean {
  const { soundVolume, soundMuted } = (settings ?? {}) as { soundVolume?: unknown; soundMuted?: unknown };
  let used = false;
  if (typeof soundVolume === 'number' && soundVolume >= 0 && soundVolume <= 100) {
    volume = soundVolume;
    used = true;
  }
  if (typeof soundMuted === 'boolean') {
    muted = soundMuted;
    used = true;
  }
  return used;
}

/** True when an optional cue should not be built at all. */
export function optionalCuesOff(): boolean {
  return muted || volume === 0;
}

/**
 * Where a cue connects. At full volume that is the speakers themselves; below it,
 * one master gain, so no envelope or timing in a cue changes.
 */
export function cueOutput(ctx: AudioContext, optional = false): AudioNode {
  const level = optional ? volume : Math.max(volume, ESSENTIAL_MIN_VOLUME);
  if (level === 100) return ctx.destination;
  const master = ctx.createGain();
  master.gain.value = level / 100;
  master.connect(ctx.destination);
  return master;
}

export function subscribeSoundSettings(page: any = (globalThis as any).window): void {
  let pushed = false;
  page?.electronAPI?.onSoundSettings?.((settings: unknown) => { if (apply(settings)) pushed = true; });
  page?.electron?.ipcRenderer?.invoke('app-config:get')
    // A change pushed meanwhile is newer than this answer.
    ?.then((config: unknown) => { if (!pushed) apply(config); })
    ?.catch(() => {});
}

subscribeSoundSettings();
