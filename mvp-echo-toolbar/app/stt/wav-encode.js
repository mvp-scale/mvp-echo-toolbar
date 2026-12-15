'use strict';

/**
 * Raw float PCM -> a 16-bit mono WAV container (44-byte RIFF header + PCM16 LE).
 * Container only: no resampling, no gain, no filtering. Samples beyond +-1 are
 * clipped. Pure; the caller owns the sample rate (live chunks are 16000).
 */
function encodeWav16(pcm, sampleRate) {
  if (!Number.isInteger(sampleRate) || sampleRate <= 0) {
    throw new RangeError('encodeWav16: sampleRate must be a positive integer');
  }
  const n = pcm ? pcm.length : 0;
  const dataBytes = n * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16); // fmt chunk size
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28); // byte rate
  buf.writeUInt16LE(2, 32); // block align
  buf.writeUInt16LE(16, 34); // bits per sample
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < n; i++) {
    let v = pcm[i];
    if (!(v === v)) v = 0; // NaN
    if (v > 1) v = 1;
    else if (v < -1) v = -1;
    const s = Math.trunc(v < 0 ? v * 32768 : v * 32767);
    buf.writeInt16LE(s, 44 + i * 2);
  }
  return buf;
}

module.exports = { encodeWav16 };
