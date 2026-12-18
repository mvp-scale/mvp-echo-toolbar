/**
 * CommonJS twin of app/renderer/app/webgpu/speech-gate.ts (same rule; test/speech-gate.test.mjs asserts they agree).
 * 100 ms frames, speech if any frame RMS > threshold, samples float [-1, 1]. Rows with `speechGate` only.
 * Also reads a PCM16 mono/stereo WAV (the dictation temp file) so the main process can gate a file.
 */
const SPEECH_RMS_THRESHOLD = 0.006;
const SPEECH_FRAME_MS = 100;
const NO_SPEECH_REASON = 'no speech';

function gateSpeech(pcm, sampleRate = 16000, threshold = SPEECH_RMS_THRESHOLD) {
  const frame = Math.max(1, Math.round((sampleRate * SPEECH_FRAME_MS) / 1000));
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

/** @returns {{pcm: Float32Array, sampleRate: number}|null} null when the file is not a PCM16 RIFF WAV */
function readWavPcm16(buf) {
  if (buf.length < 44 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') return null;
  let off = 12, rate = 16000, ch = 1, bits = 16, fmt = 1;
  while (off + 8 <= buf.length) {
    const id = buf.toString('ascii', off, off + 4), sz = buf.readUInt32LE(off + 4);
    if (id === 'fmt ') { fmt = buf.readUInt16LE(off + 8); ch = buf.readUInt16LE(off + 10); rate = buf.readUInt32LE(off + 12); bits = buf.readUInt16LE(off + 22); }
    if (id === 'data') {
      if (fmt !== 1 || bits !== 16) return null;
      const n = Math.floor((Math.min(sz, buf.length - off - 8)) / 2 / ch);
      const out = new Float32Array(n);
      for (let i = 0; i < n; i++) out[i] = buf.readInt16LE(off + 8 + i * 2 * ch) / 32768;
      return { pcm: out, sampleRate: rate };
    }
    off += 8 + sz + (sz & 1);
  }
  return null;
}

module.exports = { SPEECH_RMS_THRESHOLD, SPEECH_FRAME_MS, NO_SPEECH_REASON, gateSpeech, readWavPcm16 };
