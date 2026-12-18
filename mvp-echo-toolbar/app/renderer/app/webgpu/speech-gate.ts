/**
 * Speech gate (lane Q, wave 4): 100 ms frames, speech if ANY frame RMS exceeds the threshold, samples are
 * float [-1, 1]. Applied to registry rows with `speechGate` (Whistle, Cohere), in one place per process:
 * app/stt/adapters/loaders/index.js (CJS twin app/stt/speech-gate.js) and loaders/index.ts.
 * NOT applied to sherpa/Parakeet rows (EMPTYs risk, unmeasured).
 * Pure; no imports; no audio or text is logged.
 */
export const SPEECH_RMS_THRESHOLD = 0.006; // lab used 0.012 (-20 dB speech passed on 1 frame of 67); 0.006 gives 14 frames, 0 on 3 s silence and on synthetic RMS 0.004 noise; -30 dB speech is still dropped (see test/gpu-gate-q-loaders.test.mjs)
export const SPEECH_FRAME_MS = 100;
export const NO_SPEECH_REASON = 'no speech';

export interface GateResult { speech: boolean; maxRms: number; frames: number; reason?: string }

export function gateSpeech(pcm: ArrayLike<number>, sampleRate = 16000, threshold = SPEECH_RMS_THRESHOLD): GateResult {
  const frame = Math.max(1, Math.round((sampleRate * SPEECH_FRAME_MS) / 1000));
  // A tail shorter than a frame is judged as its own frame so a short utterance is not dropped.
  const frames = Math.ceil(pcm.length / frame);
  let maxRms = 0;
  for (let f = 0; f < frames; f++) {
    const a = f * frame, b = Math.min(pcm.length, a + frame);
    let s = 0;
    for (let i = a; i < b; i++) s += pcm[i] * pcm[i];
    const rms = Math.sqrt(s / (b - a));
    if (rms > maxRms) maxRms = rms;
  }
  const speech = maxRms > threshold;
  return speech ? { speech, maxRms, frames } : { speech, maxRms, frames, reason: NO_SPEECH_REASON };
}
