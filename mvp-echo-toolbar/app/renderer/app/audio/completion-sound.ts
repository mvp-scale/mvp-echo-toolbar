/**
 * Soft completion sound - gentle synthesized chime
 * Plays when transcription is complete and copied to clipboard, in recorded and
 * in live mode alike (one ding per session, at delivery).
 */
import { cueEngine } from './cue-engine';

export const playCompletionSound = () => cueEngine.play('done', (audioContext, t, out) => {
  const oscillator = audioContext.createOscillator();
  const gainNode = audioContext.createGain();

  oscillator.connect(gainNode);
  gainNode.connect(out);

  // Soft sine wave at A5 (880 Hz)
  oscillator.type = 'sine';
  oscillator.frequency.setValueAtTime(880, t);

  // Very soft volume with gentle fade out
  gainNode.gain.setValueAtTime(0.08, t);
  gainNode.gain.exponentialRampToValueAtTime(0.001, t + 0.5);

  oscillator.start(t);
  oscillator.stop(t + 0.5);

  oscillator.onended = () => { oscillator.disconnect(); gainNode.disconnect(); };
  return 0.5;
});
