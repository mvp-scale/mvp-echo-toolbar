// Lane E probe: Redux 4-bit MatMulNBits encoder on the ORT CPU EP (onnxruntime-node 1.30.0, native, Linux).
// usage: node probe.mjs <ortNodeDir> <modelDir> [threads]   (modelDir: encoder-model.onnx, decoder_joint-model.int8.onnx, vocab.txt)
// Prints counts / WER / ms only. Never transcript text.
import fs from 'node:fs'; import path from 'node:path'; import { createRequire } from 'node:module';
import { pathToFileURL, fileURLToPath } from 'node:url';
const HERE = path.dirname(fileURLToPath(import.meta.url)); const REPO = path.resolve(HERE, '../../../..');
const [ortDir, modelDir, thr = '4'] = process.argv.slice(2);
const ort = createRequire(path.join(ortDir, 'x.js'))('onnxruntime-node');
const { ParakeetModel } = await import(pathToFileURL(REPO + '/node_modules/parakeet.js/src/parakeet.js'));
const { ParakeetTokenizer } = await import(pathToFileURL(REPO + '/node_modules/parakeet.js/src/tokenizer.js'));
const { JsPreprocessor } = await import(pathToFileURL(REPO + '/node_modules/parakeet.js/src/mel.js'));
const W = await import(pathToFileURL(REPO + '/scripts/wine-check.mjs'));
const EV = '/tmp/probe-evalset';
const CLIPS = { ref: [REPO + '/test/fixtures/wine-ref/ref.wav', REPO + '/test/fixtures/wine-ref/ref.txt'],
  a: [EV + '/en_us-1671__row_000110.wav', EV + '/en_us-1671__row_000110.txt'], b: [EV + '/en_us-1852__row_000300.wav', EV + '/en_us-1852__row_000300.txt'] };
const wav = (p) => { const buf = fs.readFileSync(p); const dv = new DataView(buf.buffer, buf.byteOffset); let o = 12;
  while (o + 8 <= buf.length) { const id = buf.toString('latin1', o, o + 4), sz = dv.getUint32(o + 4, true);
    if (id === 'data') { const n = Math.min(sz, buf.length - o - 8) >> 1; const f = new Float32Array(n); for (let i = 0; i < n; i++) f[i] = dv.getInt16(o + 8 + 2 * i, true) / 32768; return f; } o += 8 + sz + (sz & 1); } };
const opts = { executionProviders: ['cpu'], graphOptimizationLevel: 'all', intraOpNumThreads: +thr };
let t0 = performance.now();
const enc = await ort.InferenceSession.create(path.join(modelDir, 'encoder-model.onnx'), opts);
const dec = await ort.InferenceSession.create(path.join(modelDir, 'decoder_joint-model.int8.onnx'), opts);
const id2 = []; for (const line of fs.readFileSync(path.join(modelDir, 'vocab.txt'), 'utf8').split(/\r?\n/).filter(Boolean)) { const [tok, idStr] = line.split(/\s+/); const id = parseInt(idStr, 10); if (!isNaN(id) && tok) id2[id] = tok; }
const tokenizer = new ParakeetTokenizer(id2);
const pre = new JsPreprocessor({ nMels: 128 });
const m = new ParakeetModel({ tokenizer, encoderSession: enc, joinerSession: dec, preprocessor: pre, ort, nMels: 128 });
const loadMs = Math.round(performance.now() - t0);
const out = { runtime: 'onnxruntime-node ' + ort.env?.versions?.node, ep: 'cpu (native, Linux; NOT Windows)', threads: +thr, loadMs, per: {} };
let errs = 0, n = 0;
for (const [k, [wp, tp]] of Object.entries(CLIPS)) {
  const a = wav(wp); t0 = performance.now(); let text = '';
  if (process.env.SPLIT && a.length > 16000 * 18) { // split at the quietest 100 ms window in 8-18 s (silence split, like the Redux README advises)
    let best = 8 * 16000, bv = 1e9; for (let i = 8 * 16000; i < Math.min(a.length - 16000, 18 * 16000); i += 800) { let e = 0; for (let j = 0; j < 1600; j++) e += a[i + j] ** 2; if (e < bv) { bv = e; best = i; } }
    for (const seg of [a.subarray(0, best), a.subarray(best)]) text += ' ' + ((await m.transcribe(seg, 16000, { returnTimestamps: false })).utterance_text || '');
  } else text = (await m.transcribe(a, 16000, { returnTimestamps: false })).utterance_text || '';
  const r = { utterance_text: text }; const ms = performance.now() - t0;
  const ref = fs.readFileSync(tp, 'utf8'); const w = W.wer(ref, r.utterance_text || ''); const rw = W.normalizeText(ref).split(' ').filter(Boolean).length;
  errs += w * rw; n += rw; out.per[k] = { wer: +w.toFixed(3), words: rw, sec: +(a.length / 16000).toFixed(2), ms: Math.round(ms), rtf: +(ms / 1000 / (a.length / 16000)).toFixed(2) };
}
const s = await m.transcribe(new Float32Array(48000), 16000, { returnTimestamps: false });
out.silenceWords = W.normalizeText(s.utterance_text || '').split(' ').filter(Boolean).length; out.pooledWer = +(errs / n).toFixed(3);
console.log('RESULT ' + JSON.stringify(out));
