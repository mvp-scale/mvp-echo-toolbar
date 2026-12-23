/** The microphone level for the line on screen, for both keys. Best effort: it must never touch a recording. */

/** At most this often. */
const EVERY_S = 0.1;

/** Loudness of a piece of audio as 0..1: quiet room (-55 dB) to loud speech (-15 dB). */
export function levelOf(pcm: Float32Array): number {
  if (!pcm.length) return 0;
  let sum = 0;
  for (let i = 0; i < pcm.length; i++) sum += pcm[i] * pcm[i];
  const db = 10 * Math.log10(sum / pcm.length + 1e-12);
  return Math.round(Math.min(1, Math.max(0, (db + 55) / 40)) * 100) / 100;
}

type Send = (value: number) => unknown;
const safely = (send: Send, value: number) => { try { Promise.resolve(send(value)).catch(() => {}); } catch { /* ok */ } };

/** For raw capture: call with the seconds captured so far. */
export function createPcmMeter(readRaw: (fromS: number, toS: number) => { pcm: Float32Array }, send: Send) {
  let at = 0;
  return (capturedS: number) => {
    if (capturedS >= at && capturedS - at < EVERY_S) return;
    at = capturedS;
    try { safely(send, levelOf(readRaw(Math.max(0, capturedS - EVERY_S), capturedS).pcm)); } catch { /* ok */ }
  };
}

/** For the recorder path, whose level comes once per frame as 0..1 of the spectrum: speech reaches about 0.4 of it. */
export function createSpectrumMeter(send: Send, now: () => number = () => performance.now()) {
  let at = -Infinity;
  return (level: number) => {
    if (now() - at < EVERY_S * 1000) return;
    at = now();
    safely(send, Math.round(Math.min(1, Math.max(0, level * 2.5)) * 100) / 100);
  };
}
