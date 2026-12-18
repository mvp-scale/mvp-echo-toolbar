/**
 * Whistle WebGPU port: pure parts plus the pack/weights checks. Model files come from the
 * registry row (and the published .onnx.data, hash-pinned) into an OS-temp cache by
 * _review/full-scan/probes/whistle-gpu/fetch-models.mjs. A file that cannot be obtained FAILS the
 * test; there is no skip and no ~/.cache dependency. Never prints transcript text.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { parsePack, buildModelData } from '../app/renderer/app/webgpu/loaders/whistle-vendor/pack.mjs';
import * as W from '../app/renderer/app/webgpu/loaders/whistle-js.ts';
import { whistleFiles, publishedData } from '../_review/full-scan/probes/whistle-gpu/fetch-models.mjs';

// Published sha256 (HF API, mrfakename/whistle-ONNX rev 14fc92c)
const PUB = {
  pack: '1edf33dcf5772dad142d6f19571371f98999053a7a3b4397364bea0d8f4679d0',
};
const sha = (u8) => crypto.createHash('sha256').update(u8).digest('hex');
let PACK; // set by whistleFiles; every user below awaits that first
const packPath = async () => (PACK ??= (await whistleFiles('fp32')).files.packUrl);
const loadPack = () => { const b = fs.readFileSync(PACK); return parsePack(b.buffer.slice(b.byteOffset, b.byteOffset + b.length)); };
test('model files are obtainable (registry row, size and sha256 checked)', async () => {
  PACK = (await whistleFiles('fp32')).files.packUrl;
  await whistleFiles('fp16');
});

test('the pack file is the published one', async () => {
  assert.equal(sha(fs.readFileSync(await packPath())), PUB.pack);
});
// FINDING (measured): the HF card says pack.js is byte-exact for fp32. It is not: about 82 % of
// the float words differ from the published .onnx.data, by float rounding only (worst tensor
// max|diff| / max|ref| about 1.4e-6 f32). So the check is numeric closeness to the published
// bytes, and the end-to-end WER on the rebuilt weights (probes/whistle-gpu) is the real gate.
async function worstRelErr(name, file, dt) {
  await packPath();
  const built = buildModelData(loadPack(), name);
  const ref = fs.readFileSync(await publishedData(file));
  assert.equal(built.length, ref.length, 'same size as the published data');
  const man = loadPack().man.models[name];
  const f16 = (h) => { const e = (h >> 10) & 31, m = h & 1023, s = h & 0x8000 ? -1 : 1; return e === 0 ? s * m * 2 ** -24 : s * (1 + m / 1024) * 2 ** (e - 15); };
  let worst = 0;
  for (const it of man.inits) {
    if (it.dt !== dt) continue;
    const n = it.len / (dt === 'f32' ? 4 : 2);
    const A = new Array(n), B = new Array(n);
    const dvA = new DataView(built.buffer, built.byteOffset + it.off, it.len), dvB = new DataView(ref.buffer, ref.byteOffset + it.off, it.len);
    for (let i = 0; i < n; i++) {
      A[i] = dt === 'f32' ? dvA.getFloat32(4 * i, true) : f16(dvA.getUint16(2 * i, true));
      B[i] = dt === 'f32' ? dvB.getFloat32(4 * i, true) : f16(dvB.getUint16(2 * i, true));
    }
    let mx = 0, md = 0;
    for (let i = 0; i < n; i++) { if (Number.isFinite(B[i])) mx = Math.max(mx, Math.abs(B[i])); md = Math.max(md, Math.abs(A[i] - B[i])); }
    if (mx) worst = Math.max(worst, md / mx);
  }
  return worst;
}
test('pack.js rebuilds the fp32 encoder weights to float rounding of the published data', async () => {
  assert.ok(await worstRelErr('encoder', 'encoder.onnx.data', 'f32') < 1e-5);
});
test('pack.js rebuilds the fp32 decoder weights to float rounding of the published data', async () => {
  assert.ok(await worstRelErr('decoder', 'decoder.onnx.data', 'f32') < 1e-5);
});
test('pack.js rebuilds the fp16 encoder weights to fp16 rounding of the published data', async () => {
  assert.ok(await worstRelErr('encoder_fp16', 'encoder_fp16.onnx.data', 'f16') < 2e-3);
});

test('loader is a real runtime named whistle-js', () => {
  assert.equal(W.whistleJs.name, 'whistle-js');
  assert.equal(W.whistleJs.runtime, true);
});
test('missing files resolve not-installed, never throw', async () => {
  const r = await W.whistleJs.load({ modelId: 'x', loader: 'whistle-js', urls: { packUrl: 'p' } }, {});
  assert.equal(r.ok, false);
  assert.equal(r.code, 'not-installed');
  assert.match(r.error, /encoderUrl|decoderUrl/);
});
test('GPU passes are capped at 30 s, with a quiet-point cut', () => {
  const rate = 16000, n = rate * 70;
  const wav = new Float32Array(n).fill(0.1);
  for (let i = rate * 29; i < rate * 29.5; i++) wav[i] = 0;
  const plan = W.planWindows(wav, rate, 30);
  assert.equal(plan.reduce((s, [a, b]) => s + (b - a), 0), n);
  for (const [a, b] of plan) assert.ok(b - a <= rate * 30);
  assert.ok(plan.length >= 3);
  assert.equal(W.planWindows(new Float32Array(rate * 10), rate, 30).length, 1);
});
test('digital and near silence is gated to empty text', () => {
  assert.equal(W.isSilent(new Float32Array(48000)), true);
  const noise = new Float32Array(48000).map((_, i) => 0.0002 * Math.sin(i));
  assert.equal(W.isSilent(noise), true);
  const loud = new Float32Array(48000).map((_, i) => 0.1 * Math.sin(i / 7));
  assert.equal(W.isSilent(loud), false);
});
test('resample to 16 kHz keeps the duration', () => {
  const out = W.resampleTo16k(new Float32Array(48000), 48000);
  assert.equal(out.length, 16000);
  const same = new Float32Array(10);
  assert.equal(W.resampleTo16k(same, 16000), same);
});
test('the encoder graph follows the probed precision, the decoder is always fp32', () => {
  assert.deepEqual(W.graphPlan('fp16', true), { encoder: 'fp16', decoder: 'fp32' });
  assert.deepEqual(W.graphPlan('fp16', false), { encoder: 'fp32', decoder: 'fp32' });
  assert.deepEqual(W.graphPlan('fp32', true), { encoder: 'fp32', decoder: 'fp32' });
});
