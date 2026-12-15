import { cueOutput } from './sound-volume';

/** Two quiet notices, deliberately unlike the completion bell and the warble. */
function tones(notes: Array<{ hz: number; at: number; length: number }>, gain: number): void {
  try {
    const ctx = new (window.AudioContext || (window as any).webkitAudioContext)();
    const out = cueOutput(ctx);
    notes.forEach(({ hz, at, length }, i) => {
      const osc = ctx.createOscillator();
      const vol = ctx.createGain();
      osc.connect(vol);
      vol.connect(out);
      osc.type = 'sine';
      const start = ctx.currentTime + at;
      osc.frequency.setValueAtTime(hz, start);
      vol.gain.setValueAtTime(gain, start);
      vol.gain.exponentialRampToValueAtTime(0.001, start + length);
      osc.start(start);
      osc.stop(start + length);
      if (i === notes.length - 1) osc.onended = () => ctx.close();
    });
  } catch (e) {
    console.warn('Could not play notice sound:', e);
  }
}

/** "That press did nothing": one short low blip. */
export const playRefusedSound = () => tones([{ hz: 220, at: 0, length: 0.15 }], 0.1);

/** "I heard no speech": two soft falling notes. */
export const playNothingHeardSound = () =>
  tones([{ hz: 392, at: 0, length: 0.16 }, { hz: 294, at: 0.18, length: 0.18 }], 0.07);
