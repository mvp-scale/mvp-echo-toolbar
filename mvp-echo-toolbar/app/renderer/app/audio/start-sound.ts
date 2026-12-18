/**
 * Capture-ready "talk now" cue: a short rising two-note chirp (C5 to G5).
 *
 * One of the only two sounds the app makes on a dictation (the other is the
 * single high "done" ding, playCompletionSound, 880 Hz), the same in recorded
 * and live mode: RISING = "go / start talking", a single high tone = "done".
 * Fired only when the mic is CONFIRMED live (frames flowing + track unmuted),
 * not on keypress, so it is the authoritative signal for when to start speaking.
 */
import { cueEngine } from './cue-engine';

export const playStartSound = () => cueEngine.play('start', (audioContext, t, out) => {
  const osc = audioContext.createOscillator();
  const gain = audioContext.createGain();
  osc.connect(gain);
  gain.connect(out);

  osc.type = 'sine';
  // Two quick rising notes on one oscillator: C5 then G5.
  osc.frequency.setValueAtTime(523, t);
  osc.frequency.setValueAtTime(784, t + 0.09);

  // Soft envelope with a dip between the notes so it reads as "di-dit".
  gain.gain.setValueAtTime(0.0001, t);
  gain.gain.exponentialRampToValueAtTime(0.07, t + 0.012);
  gain.gain.exponentialRampToValueAtTime(0.02, t + 0.085);
  gain.gain.setValueAtTime(0.07, t + 0.092);
  gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.2);

  osc.start(t);
  osc.stop(t + 0.22);
  osc.onended = () => { osc.disconnect(); gain.disconnect(); };
  return 0.22;
});
