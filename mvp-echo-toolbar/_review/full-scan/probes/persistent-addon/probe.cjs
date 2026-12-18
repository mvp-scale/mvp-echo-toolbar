// Probe (Linux native, A->V): does sherpa-onnx-node 2.0.4 load the 110M CTC row and give the same text twice, warm faster than cold?
const path = require('path');
const sh = require(path.join(process.argv[2], 'node_modules/sherpa-onnx-node'));
const dir = process.argv[3];
const t0 = Date.now();
const rec = new sh.OfflineRecognizer({
  featConfig: { sampleRate: 16000, featureDim: 80 },
  modelConfig: { nemoCtc: { model: dir + '/model.int8.onnx' }, tokens: dir + '/tokens.txt', numThreads: 2, provider: 'cpu', debug: 0 },
});
const load = Date.now() - t0;
const wave = sh.readWave(process.argv[4]);
const run = () => { const t = Date.now(); const s = rec.createStream(); s.acceptWaveform({ samples: wave.samples, sampleRate: wave.sampleRate }); rec.decode(s); const r = rec.getResult(s); return [Date.now() - t, r.text]; };
const a = run(), b = run();
console.log(JSON.stringify({ loadMs: load, coldCallMs: a[0], warmCallMs: b[0], sameText: a[1] === b[1], chars: a[1].length, rate: wave.sampleRate }));
