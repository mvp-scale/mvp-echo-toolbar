/** WP8a — raw PCM16 WAV container for live chunks. */
const { test, describe } = require('node:test');
const assert = require('node:assert');
const { encodeWav16 } = require('../app/stt/wav-encode');

describe('encodeWav16', () => {
  test('writes RIFF/fmt fields for PCM, mono, 16000 Hz, 16-bit', () => {
    const b = encodeWav16(new Float32Array([0, 0.25, -0.25]), 16000);
    assert.strictEqual(b.toString('ascii', 0, 4), 'RIFF');
    assert.strictEqual(b.toString('ascii', 8, 12), 'WAVE');
    assert.strictEqual(b.toString('ascii', 12, 16), 'fmt ');
    assert.strictEqual(b.readUInt32LE(16), 16);
    assert.strictEqual(b.readUInt16LE(20), 1, 'PCM');
    assert.strictEqual(b.readUInt16LE(22), 1, 'mono');
    assert.strictEqual(b.readUInt32LE(24), 16000);
    assert.strictEqual(b.readUInt32LE(28), 32000, 'byte rate');
    assert.strictEqual(b.readUInt16LE(32), 2, 'block align');
    assert.strictEqual(b.readUInt16LE(34), 16, 'bits');
    assert.strictEqual(b.toString('ascii', 36, 40), 'data');
  });

  test('data size and total length are 44 + 2n', () => {
    for (const n of [0, 1, 1000]) {
      const b = encodeWav16(new Float32Array(n), 16000);
      assert.strictEqual(b.length, 44 + 2 * n);
      assert.strictEqual(b.readUInt32LE(40), 2 * n);
      assert.strictEqual(b.readUInt32LE(4), 36 + 2 * n);
    }
  });

  test('+-1 and beyond are clipped to the 16-bit range', () => {
    const b = encodeWav16(new Float32Array([1, -1, 3.5, -9]), 16000);
    assert.strictEqual(b.readInt16LE(44), 32767);
    assert.strictEqual(b.readInt16LE(46), -32768);
    assert.strictEqual(b.readInt16LE(48), 32767);
    assert.strictEqual(b.readInt16LE(50), -32768);
  });

  test('0.5 encodes as 16383', () => {
    const b = encodeWav16(new Float32Array([0.5]), 16000);
    assert.strictEqual(b.readInt16LE(44), 16383);
  });

  test('no resampling or gain: the sample count and rate are kept as given', () => {
    const b = encodeWav16(new Float32Array(480), 48000);
    assert.strictEqual(b.readUInt32LE(24), 48000);
    assert.strictEqual(b.readUInt32LE(40), 960);
    const quiet = encodeWav16(new Float32Array([0.001]), 16000);
    assert.strictEqual(quiet.readInt16LE(44), 32, 'no normalisation: 0.001 stays quiet');
  });

  test('NaN becomes silence and a bad sample rate is a programming error', () => {
    assert.strictEqual(encodeWav16(new Float32Array([NaN]), 16000).readInt16LE(44), 0);
    assert.throws(() => encodeWav16(new Float32Array(1), 0), RangeError);
  });
});
