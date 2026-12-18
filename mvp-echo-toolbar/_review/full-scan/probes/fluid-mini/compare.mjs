// usage: node compare.mjs <cache dir> <name> <wav>   prints counts, WER vs python hyp, timings. No text printed.
import fs from 'node:fs'; import path from 'node:path'; import { createRequire } from 'node:module';
import { createFluidMini, readWav16k } from '../../../../app/stt/adapters/loaders/fluid-mini-ort.mjs';
const [cache, name, wavPath] = process.argv.slice(2);
const ort = createRequire(path.join(cache, 'nodeort/x.js'))('onnxruntime-node');
const t0 = performance.now(); const m = await createFluidMini({ ort, dir: path.join(cache, 'model') }); const loadMs = performance.now() - t0;
const wav = readWav16k(fs.readFileSync(wavPath));
const a = await m.transcribe(wav, 16000); const first = a.metrics;
const b = await m.transcribe(wav, 16000);
const ref = fs.readFileSync(path.join(cache, 'out', name + '.hyp.txt'), 'utf8').trim().split(/\s+/);
const hyp = a.text.trim().split(/\s+/);
function wer(r, h) { const d = Array.from({ length: r.length + 1 }, (_, i) => [i, ...Array(h.length).fill(0)]); for (let j = 0; j <= h.length; j++) d[0][j] = j;
  for (let i = 1; i <= r.length; i++) for (let j = 1; j <= h.length; j++) d[i][j] = Math.min(d[i-1][j] + 1, d[i][j-1] + 1, d[i-1][j-1] + (r[i-1] === h[j-1] ? 0 : 1)); return d[r.length][h.length] / r.length; }
console.log(JSON.stringify({ name, audio_s: +(wav.length / 16000).toFixed(1), loadMs: Math.round(loadMs), refWords: ref.length, hypWords: hyp.length, werVsPython: wer(ref, hyp), identical: a.text === b.text && a.text.trim() === ref.join(' '), cold: Object.fromEntries(Object.entries(first).map(([k, v]) => [k, Math.round(v)])), warm: Object.fromEntries(Object.entries(b.metrics).map(([k, v]) => [k, Math.round(v)])) }));
const gt = process.argv[5]; if (gt) { const g = fs.readFileSync(gt, 'utf8').toLowerCase().replace(/[^a-z' ]/g, ' ').trim().split(/\s+/); console.log('werVsGroundTruth', wer(g, hyp.map((w) => w.toLowerCase().replace(/[^a-z']/g, '')).filter(Boolean))); }
