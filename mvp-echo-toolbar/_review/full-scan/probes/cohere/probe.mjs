// Lane E: Cohere Nano q4 (ryusei-46 rev 6166e6d) on the ORT CPU EP (onnxruntime-node, native, Linux; NOT Windows).
// usage: node probe.mjs <ortNodeDir> <modelDir> [threads]   Prints counts / WER / ms only. Never transcript text.
import fs from 'node:fs'; import path from 'node:path'; import { createRequire } from 'node:module'; import { pathToFileURL, fileURLToPath } from 'node:url';
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const [ortDir, dir, thr = '4'] = process.argv.slice(2);
const ort = createRequire(path.join(ortDir, 'x.js'))('onnxruntime-node');
const core = await import(pathToFileURL(REPO + '/app/stt/adapters/loaders/cohere-ort.mjs'));
const { readWav16k } = await import(pathToFileURL(REPO + '/app/stt/adapters/loaders/fluid-mini-ort.mjs'));
const W = await import(pathToFileURL(REPO + '/scripts/wine-check.mjs'));
const EV = '/tmp/probe-evalset';
const CLIPS = { ref: [REPO + '/test/fixtures/wine-ref/ref.wav', REPO + '/test/fixtures/wine-ref/ref.txt'],
  a: [EV + '/en_us-1671__row_000110.wav', EV + '/en_us-1671__row_000110.txt'], b: [EV + '/en_us-1852__row_000300.wav', EV + '/en_us-1852__row_000300.txt'] };
let t0 = performance.now(); const m = await core.createCohere({ ort, dir, threads: +thr }); const loadMs = Math.round(performance.now() - t0);
const out = { runtime: 'onnxruntime-node ' + ort.env?.versions?.node, ep: 'cpu (native, Linux; NOT Windows)', threads: +thr, loadMs, per: {} };
let errs = 0, n = 0;
for (const [k, [wp, tp]] of Object.entries(CLIPS)) {
  const a = readWav16k(new Uint8Array(fs.readFileSync(wp))); t0 = performance.now(); const r = await m.transcribe(a, 16000); const ms = performance.now() - t0;
  const ref = fs.readFileSync(tp, 'utf8'); const w = W.wer(ref, r.text); const rw = W.normalizeText(ref).split(' ').filter(Boolean).length; errs += w * rw; n += rw;
  out.per[k] = { wer: +w.toFixed(3), words: rw, sec: +(a.length / 16000).toFixed(2), ms: Math.round(ms), rtf: +(ms / 1000 / (a.length / 16000)).toFixed(2), encMs: r.metrics.encodeMs, decMs: r.metrics.decodeMs };
}
out.pooledWer = +(errs / n).toFixed(3);
const wc = (t) => W.normalizeText(t).split(' ').filter(Boolean).length;
out.silenceZerosWords = wc((await m.transcribe(new Float32Array(48000), 16000)).text);
let s = 1; const noise = (amp) => Float32Array.from({ length: 48000 }, () => { s = (s * 1103515245 + 12345) & 0x7fffffff; return amp * (s / 0x7fffffff - 0.5) * 2; });
out.silenceNoise0_01Words = wc((await m.transcribe(noise(0.01), 16000)).text); out.silenceNoise0_001Words = wc((await m.transcribe(noise(0.001), 16000)).text);
const long = new Float32Array(16000 * 65); for (let i = 0; i < 3; i++) long.set(readWav16k(new Uint8Array(fs.readFileSync(CLIPS.b[0]))).subarray(0, 16000 * 21), i * 16000 * 21);
t0 = performance.now(); const lr = await m.transcribe(long, 16000); out.long65s = { passes: lr.metrics.passes, ms: Math.round(performance.now() - t0), words: wc(lr.text) };
console.log('RESULT ' + JSON.stringify(out));
