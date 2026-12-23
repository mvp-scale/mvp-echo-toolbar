/** audio/level-meter.ts: the voice level behind the line on screen, for both ways of recording. */
import { test } from 'node:test';
import assert from 'node:assert';
const { levelOf, createPcmMeter, createSpectrumMeter } = await import('../app/renderer/app/audio/level-meter.ts');

test('silence is 0, a quiet room about 0, loud speech 1, and speech in between moves it', () => {
  assert.strictEqual(levelOf(new Float32Array(0)), 0);
  assert.strictEqual(levelOf(new Float32Array(100)), 0);
  assert.ok(levelOf(new Float32Array(100).fill(0.002)) < 0.1);
  const speech = levelOf(new Float32Array(100).fill(0.05)); assert.ok(speech > 0.5 && speech < 0.9);
  assert.strictEqual(levelOf(new Float32Array(100).fill(0.5)), 1);
});

test('raw capture: ten times a second at most, the last tenth only, and nothing it meets can throw', () => {
  const asked = []; const sent = [];
  const meter = createPcmMeter((a, b) => { asked.push([a, b]); return { pcm: new Float32Array(10).fill(0.05) }; }, (v) => sent.push(v));
  meter(0.5); meter(0.55); meter(0.7);
  assert.deepStrictEqual(asked.map(([a, b]) => [a.toFixed(1), b]), [['0.4', 0.5], ['0.6', 0.7]]);
  assert.strictEqual(sent.length, 2);
  createPcmMeter(() => { throw new Error('x'); }, () => {})(1);
  createPcmMeter(() => ({ pcm: new Float32Array(1) }), () => { throw new Error('x'); })(1);
});

test('recorder path: throttled and clamped', () => {
  let t = 0; const sent = []; const meter = createSpectrumMeter((v) => sent.push(v), () => t);
  meter(0.2); t = 50; meter(0.9); t = 120; meter(0.9);
  assert.deepStrictEqual(sent, [0.5, 1]);
});
