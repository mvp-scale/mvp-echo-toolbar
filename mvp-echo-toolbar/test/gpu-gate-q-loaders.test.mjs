// Lane Q: differential canary + speech gate (TS source and CJS twin) + the threshold measurement on the reference clip.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
const here = path.dirname(fileURLToPath(import.meta.url));
const req = createRequire(import.meta.url);
const C = await import('../app/renderer/app/webgpu/differential-canary.ts');
const G = await import('../app/renderer/app/webgpu/speech-gate.ts');
const GJ = req('../app/stt/speech-gate.js');

const T = (s) => ({ label: 'adapter-max', run: async () => s });
test('canary: same normalised text passes; punctuation and case do not count', async () => {
  const r = await C.runDifferentialCanary([T('He hoped, there'), { label: 'default', run: async () => 'he hoped there' }, { label: 'reference', run: async () => 'HE HOPED THERE' }]);
  assert.equal(r.ok, true); assert.equal(r.referenceRan, true); assert.equal(r.runs.length, 3);
});
test('canary: differing text throws the loud error and never carries the text', async () => {
  const secret = 'zebra quartz';
  await assert.rejects(C.runDifferentialCanary([T('the cat sat'), { label: 'default', run: async () => `the ${secret} sat` }]),
    (e) => e.name === 'DifferentialCanaryError' && /differential canary: text differs/.test(e.message) && !e.message.includes('zebra') && e.report.maxWer > 0);
});
test('canary: fewer than two runs is an error, not a pass', async () => {
  await assert.rejects(C.runDifferentialCanary([T('a')]), /at least two runs/);
});
test('canary: loaderRun sets limitsMode, unloads before the next run, and a refusal throws', async () => {
  const log = [];
  const deps = { load: async (spec) => { log.push(`load:${spec.loaderOptions.limitsMode}`); return { ok: true, model: { transcribe: async () => ({ text: 'same words' }) } }; }, unload: async () => { log.push('unload'); } };
  const mk = (l) => C.loaderRun(deps, { modelId: 'm', loader: 'x', urls: {} }, {}, new Float32Array(10), 16000, l);
  const r = await C.runDifferentialCanary([mk('adapter-max'), mk('default')]);
  assert.deepEqual(log, ['load:adapter-max', 'unload', 'load:default', 'unload']); assert.equal(r.ok, true);
  const bad = C.loaderRun({ ...deps, load: async () => ({ ok: false, code: 'model-unavailable', error: 'GPU unavailable: x' }) }, { modelId: 'm', loader: 'x', urls: {} }, {}, new Float32Array(1), 16000, 'default');
  await assert.rejects(bad.run(), /refused/);
});

function readWav(buf) { const w = GJ.readWavPcm16(buf); assert.ok(w); return w; }
const ref = readWav(fs.readFileSync(path.join(here, 'fixtures/wine-ref/ref.wav')));
const atten = (db) => ref.pcm.map((v) => v * 10 ** (db / 20));

test('speech gate: threshold 0.006, 100 ms frames; TS and CJS agree', () => {
  assert.equal(G.SPEECH_RMS_THRESHOLD, 0.006); assert.equal(GJ.SPEECH_RMS_THRESHOLD, 0.006);
  for (const db of [0, -10, -20, -30, -40]) {
    const a = G.gateSpeech(atten(db), 16000), b = GJ.gateSpeech(atten(db), 16000);
    assert.equal(a.speech, b.speech, `${db} dB`); assert.ok(Math.abs(a.maxRms - b.maxRms) < 1e-9);
  }
});
function framesAbove(x, thr) { let n = 0, t = 0; for (let a = 0; a < x.length; a += 1600) { const b = Math.min(x.length, a + 1600); let s = 0; for (let i = a; i < b; i++) s += x[i] * x[i]; if (Math.sqrt(s / (b - a)) > thr) n++; t++; } return [n, t]; }
test('speech gate frame counts on ref.wav at threshold 0.006 (reported) and the 0.004 trade-off', () => {
  const rows = [0, -10, -20, -30].map((db) => `${db} dB: ${framesAbove(atten(db), 0.006).join('/')} frames above 0.006, ${framesAbove(atten(db), 0.004).join('/')} above 0.004`);
  console.log('FRAMES\n' + rows.join('\n'));
  assert.ok(framesAbove(atten(-20), 0.006)[0] >= 10, 'comfortable margin at -20 dB');
  assert.equal(framesAbove(atten(-30), 0.004)[0], 0, '-30 dB speech peaks at RMS 0.0038: no threshold at or above 0.004 keeps it');
  // synthetic (NOT recorded) room noise, RMS ~0.004: clean at 0.006, not at 0.004
  let s = 5; const noise = new Float32Array(128000).map(() => { let a = 0; for (let j = 0; j < 12; j++) { s = (s * 1103515245 + 12345) & 0x7fffffff; a += s / 0x7fffffff; } return (a - 6) * 0.004; });
  assert.equal(G.gateSpeech(noise, 16000).speech, false, 'synthetic RMS 0.004 noise is not speech at 0.006');
  assert.equal(framesAbove(noise, 0.004)[0] > 0, true, 'and would be at 0.004');
});
test('speech gate measurement on ref.wav: speech kept at 0, -10 and -20 dB; -30 dB dropped (reported)', () => {
  const rows = [0, -10, -20, -30].map((db) => { const r = G.gateSpeech(atten(db), 16000); return `${db} dB: speech=${r.speech} maxRms=${r.maxRms.toFixed(5)}`; });
  console.log('GATE TABLE (threshold 0.006)\n' + rows.join('\n'));
  assert.equal(G.gateSpeech(atten(0)).speech, true);
  assert.equal(G.gateSpeech(atten(-10)).speech, true);
  assert.equal(G.gateSpeech(atten(-20)).speech, true, 'the gate must not drop speech at -20 dB');
});
test('speech gate: digital silence and low noise are "no speech" with the reason', () => {
  const r = G.gateSpeech(new Float32Array(48000));
  assert.equal(r.speech, false); assert.equal(r.reason, 'no speech');
  const n = new Float32Array(48000).map((_, i) => 0.007 * Math.sin(i)); // RMS ~0.005
  assert.equal(G.gateSpeech(n).speech, false);
  assert.equal(G.gateSpeech(new Float32Array(0)).speech, false);
});
test('speech gate: a short tail is judged as its own frame', () => {
  const x = new Float32Array(1700); x.fill(0.5, 1600); // last 100 samples loud
  assert.equal(G.gateSpeech(x, 16000).speech, true);
});
