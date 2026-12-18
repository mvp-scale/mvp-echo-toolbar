import { cueEngine } from './cue-engine';

/** Two quiet notices, deliberately unlike the completion bell and the warble. */
function tones(name: string, notes: Array<{ hz: number; at: number; length: number }>, gain: number): void {
  cueEngine.play(name, (ctx, t, out) => {
    let total = 0;
    notes.forEach(({ hz, at, length }) => {
      const osc = ctx.createOscillator();
      const vol = ctx.createGain();
      osc.connect(vol);
      vol.connect(out);
      osc.type = 'sine';
      const start = t + at;
      osc.frequency.setValueAtTime(hz, start);
      vol.gain.setValueAtTime(gain, start);
      vol.gain.exponentialRampToValueAtTime(0.001, start + length);
      osc.start(start);
      osc.stop(start + length);
      osc.onended = () => { osc.disconnect(); vol.disconnect(); };
      total = Math.max(total, at + length);
    });
    return total;
  });
}

/** "That press did nothing": one short low blip. */
export const playRefusedSound = () => tones('refused', [{ hz: 220, at: 0, length: 0.15 }], 0.1);

/** "I heard no speech": two soft falling notes. */
export const playNothingHeardSound = () =>
  tones('nothing', [{ hz: 392, at: 0, length: 0.16 }, { hz: 294, at: 0.18, length: 0.18 }], 0.07);
