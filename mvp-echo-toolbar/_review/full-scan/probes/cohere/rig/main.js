// ORT A/B stage-1 rig (P10 recipe rebuilt): Electron 43 + SwiftShader WebGPU, one row x one arm x one EP mode.
// Run through run.sh. NOT Windows GPU proof: the adapter is the software one, and the output says so.
// env: ROW=redux|whistle|v2dec  ORT_DIR=<pkg>/dist  ORT_BUNDLE=<file>  MODE=gpu|wasm  CLIPS=ref,a,b,silence  WORK=<cache dir>
// Output: one RESULT json line. Only counts, WER and EP facts; never transcript text.
const { app, BrowserWindow } = require('electron');
const http = require('http'); const fs = require('fs'); const path = require('path');
const REPO = path.resolve(__dirname, '../../../../..');
const WORK = process.env.WORK;
const ROW = process.env.ROW, MODE = process.env.MODE || 'gpu';
const EV = '/tmp/probe-evalset';
const CLIPS = {
  ref: [REPO + '/test/fixtures/wine-ref/ref.wav', REPO + '/test/fixtures/wine-ref/ref.txt'],
  a: [EV + '/en_us-1671__row_000110.wav', EV + '/en_us-1671__row_000110.txt'],
  b: [EV + '/en_us-1852__row_000300.wav', EV + '/en_us-1852__row_000300.txt'],
  silence: [null, null],
};
const want = (process.env.CLIPS || 'ref,silence').split(',');
const roots = {
  '/ort/': process.env.ORT_DIR + '/', '/pjs/': REPO + '/node_modules/parakeet.js/',
  '/redux/': WORK + '/models/redux/', '/whistle/': WORK + '/models/whistle/', '/v2/': WORK + '/models/v2/',
  '/clips/': '/', '/wp/': WORK + '/models/whistle/', '/cohere/': process.env.COHERE_DIR + '/', '/app/': REPO + '/app/', '/bundle/': '/tmp/lane-e/bundle/',
};
const types = { '.mjs': 'text/javascript', '.js': 'text/javascript', '.wasm': 'application/wasm', '.html': 'text/html' };
const wavs = want.map((k) => ({ k, wav: CLIPS[k][0] }));
const page = `<!doctype html><script type="importmap">{"imports":{"onnxruntime-web":"/ort/${process.env.ORT_BUNDLE}"}}</script>
<script type="module">
globalThis.__mvpAllowSoftwareGpu = true; /* TEST FLAG: this rig runs on SwiftShader (software); ort-device.ts refuses software adapters otherwise */
const ROW = ${JSON.stringify(ROW)}, MODE = ${JSON.stringify(MODE)}, WAVS = ${JSON.stringify(wavs)};
const out = { row: ROW, mode: MODE, ortDir: ${JSON.stringify(process.env.ARM_LABEL)}, bundle: ${JSON.stringify(process.env.ORT_BUNDLE)}, isolated: self.crossOriginIsolated, adapterKind: 'SwiftShader (software), not a Windows GPU', clips: {} };
const done = () => console.log('RESULT ' + JSON.stringify(out));
async function loadWav(p) {
  const buf = await (await fetch('/clips' + p)).arrayBuffer(); const dv = new DataView(buf);
  let off = 12, rate = 16000, data = null;
  while (off + 8 <= buf.byteLength) { const id = String.fromCharCode(...new Uint8Array(buf, off, 4)); const sz = dv.getUint32(off + 4, true);
    if (id === 'fmt ') rate = dv.getUint32(off + 12, true);
    if (id === 'data') { const n = Math.min(sz, buf.byteLength - off - 8) >> 1; data = new Float32Array(n); for (let i = 0; i < n; i++) data[i] = dv.getInt16(off + 8 + 2 * i, true) / 32768; break; }
    off += 8 + sz + (sz & 1); }
  return { data, rate };
}
const silence = () => ({ data: new Float32Array(16000 * 3), rate: 16000 });
let ort, epLog = [], devReq = 0;
try {
  const a = await navigator.gpu?.requestAdapter();
  out.adapter = a ? { desc: a.info?.description || a.info?.vendor, f16: a.features.has('shader-f16'), maxBufferSize: a.limits.maxBufferSize, maxStorageBinding: a.limits.maxStorageBufferBindingSize } : null;
  if (a) { const rd = GPUAdapter.prototype.requestDevice; GPUAdapter.prototype.requestDevice = function (...x) { devReq++; return rd.apply(this, x); }; }
  const mod = await import('onnxruntime-web'); ort = mod.default || mod; out.ortVersion = ort.env.versions?.web;
  ort.env.wasm.wasmPaths = '/ort/'; ort.env.wasm.numThreads = 1;
  const create = ort.InferenceSession.create.bind(ort.InferenceSession);
  ort.InferenceSession.create = async (m, o) => { const eps = (o?.executionProviders || []).map((e) => e.name || e); epLog.push(eps.join('+') || 'default'); return create(m, o); };

  if (ROW === 'v2dec') {
    const t0 = performance.now();
    const bytes = new Uint8Array(await (await fetch('/v2/decoder_joint-model.int8.onnx')).arrayBuffer());
    const s = await ort.InferenceSession.create(bytes, { executionProviders: ['wasm'], graphOptimizationLevel: 'all' });
    out.sessionMs = Math.round(performance.now() - t0); out.inputs = s.inputNames; out.outputs = s.outputNames;
    let seed = 12345; const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff) - 0.5;
    const enc = new Float32Array(1024); for (let i = 0; i < 1024; i++) enc[i] = rnd();
    const st = () => new Float32Array(2 * 640).map(() => rnd() * 0.1);
    const feeds = { encoder_outputs: new ort.Tensor('float32', enc, [1, 1024, 1]), targets: new ort.Tensor('int32', Int32Array.of(7), [1, 1]), target_length: new ort.Tensor('int32', Int32Array.of(1), [1]),
      input_states_1: new ort.Tensor('float32', st(), [2, 1, 640]), input_states_2: new ort.Tensor('float32', st(), [2, 1, 640]) };
    const r = await s.run(feeds);
    const lg = r.outputs.data; let h = 0, best = 0; for (let i = 0; i < lg.length; i++) { h = (h * 31 + Math.round(lg[i] * 1000)) | 0; if (lg[i] > lg[best]) best = i; }
    out.logitsLen = lg.length; out.logitsHash = h; out.argmax = best; out.finite = Array.from(lg).every(Number.isFinite);
    out.ok = true; out.eps = epLog; done();
  } else if (ROW === 'redux') {
    const { ParakeetModel } = await import('/pjs/src/index.js');
    const cfg = { encoderUrl: '/redux/encoder-model.onnx', decoderUrl: '/redux/decoder_joint-model.int8.onnx', tokenizerUrl: '/redux/vocab.txt', backend: MODE === 'gpu' ? 'webgpu-hybrid' : 'wasm', preprocessorBackend: 'js',
      filenames: { encoder: 'encoder-model.onnx', decoder: 'decoder_joint-model.int8.onnx' } };
    let t0 = performance.now(); const m = await ParakeetModel.fromUrls(cfg); out.loadMs = Math.round(performance.now() - t0);
    out.eps = epLog; out.webgpuDeviceSet = !!ort.env.webgpu?.device; out.deviceRequests = devReq;
    for (const { k, wav } of WAVS) {
      const c = wav ? await loadWav(wav) : silence(); t0 = performance.now();
      const r = await m.transcribe(c.data, c.rate, { returnTimestamps: false });
      out.clips[k] = { hyp: r.utterance_text || '', ms: Math.round(performance.now() - t0), sec: c.data.length / c.rate };
    }
    out.ok = true; done();
  } else if (ROW === 'cohere-ts') {
    // The real app loader (cohere.ts, esbuild bundle) with registry-style urls and a stub LoaderEnv.
    const { cohere } = await import('/bundle/cohere.mjs');
    const o = location.origin; let adoptedModel = null;
    const env = { backend: 'webgpu-hybrid', encoderQuant: 'fp32', loss: { wasLost: async () => false }, watchGpuDevice: async () => {}, deviceAlive: async () => true, adopt: (m) => { adoptedModel = m; }, onProgress: () => {} };
    const spec = { modelId: 'webgpu-cohere-nano', loader: 'cohere', variant: 'q4', urls: { encoderUrl: o + '/cohere/onnx/encoder_q4.onnx', decoderUrl: o + '/cohere/onnx/decoder_q4.onnx', tokenizerUrl: o + '/cohere/tokenizer.json' }, loaderOptions: {} };
    let t0 = performance.now(); const lr = await cohere.load(spec, env); out.loadMs = Math.round(performance.now() - t0);
    out.loadOk = lr.ok; out.eps = lr.ok ? lr.model.eps : null; out.code = lr.code; out.err = lr.error;
    if (lr.ok) {
      const refuse = await cohere.load(spec, { ...env, backend: 'wasm' }); out.refusesWasm = !refuse.ok && refuse.code === 'model-unavailable';
      for (const { k, wav } of WAVS) { const c = wav ? await loadWav(wav) : silence(); t0 = performance.now(); const r = await lr.model.transcribe(c.data, c.rate);
        out.clips[k] = { hyp: r.text || '', ms: Math.round(performance.now() - t0), sec: c.data.length / c.rate, metrics: r.metrics }; }
    }
    out.ok = !!lr.ok; done();
  } else if (ROW === 'cohere') {
    const core = await import('/app/stt/adapters/loaders/cohere-ort.mjs');
    const get = async (u) => new Uint8Array(await (await fetch(u)).arrayBuffer());
    let t0 = performance.now();
    const encoder = await ort.InferenceSession.create(await get('/cohere/onnx/encoder_q4.onnx'), { executionProviders: [MODE === 'gpu' ? 'webgpu' : 'wasm'], graphOptimizationLevel: 'all' });
    out.webgpuDeviceSet = !!ort.env.webgpu?.device;
    const decoder = await ort.InferenceSession.create(await get('/cohere/onnx/decoder_q4.onnx'), { executionProviders: ['wasm'], graphOptimizationLevel: 'all' });
    const tok = new core.Tokenizer(JSON.parse(new TextDecoder().decode(await get('/cohere/tokenizer.json'))));
    out.loadMs = Math.round(performance.now() - t0); out.eps = epLog; out.deviceRequests = devReq;
    const m = new core.CohereModel({ ort, encoder, decoder, tokenizer: tok });
    for (const { k, wav } of WAVS) {
      const c = wav ? await loadWav(wav) : silence(); t0 = performance.now();
      const r = await m.transcribe(c.data, c.rate);
      out.clips[k] = { hyp: r.text || '', ms: Math.round(performance.now() - t0), sec: c.data.length / c.rate, metrics: r.metrics };
    }
    out.ok = true; done();
  } else if (ROW === 'whistle') {
    const { parsePack } = await import('/wp/js/pack.js'); const { Tokenizer, Engram, transcribe } = await import('/wp/js/whistle.js'); const { OrtBackend } = await import('/wp/js/backend.js');
    const pb = await (await fetch('/wp/whistle.pack')).arrayBuffer(); const pack = parsePack(pb); const man = pack.man;
    const fb = new Float32Array(pack.buf.slice(pack.base + man.melfb.src, pack.base + man.melfb.src + 257 * 80 * 4));
    const ctx = { tok: new Tokenizer(man.tok), fb, engram: new Engram(pack) };
    const get = async (u) => new Uint8Array(await (await fetch(u)).arrayBuffer());
    const mk = async (n, ep) => ort.InferenceSession.create(await get('/wp/onnx/' + n + '.onnx'), { executionProviders: [ep], graphOptimizationLevel: 'all', externalData: [{ path: n + '.onnx.data', data: await get('/wp/onnx/' + n + '.onnx.data') }] });
    let t0 = performance.now();
    const enc = await mk('encoder', MODE === 'gpu' ? 'webgpu' : 'wasm'); out.webgpuDeviceSet = !!ort.env.webgpu?.device; const dec = await mk('decoder', 'wasm');
    out.loadMs = Math.round(performance.now() - t0); out.eps = epLog; out.deviceRequests = devReq;
    const be = new OrtBackend(ort, enc, dec);
    for (const { k, wav } of WAVS) {
      const c = wav ? await loadWav(wav) : silence(); t0 = performance.now();
      const r = await transcribe(be, ctx, c.data, { language: 'en' });
      out.clips[k] = { hyp: r.text || '', ms: Math.round(performance.now() - t0), sec: c.data.length / c.rate, msPerStep: r.timing && +r.timing.ms_per_step.toFixed(1) };
    }
    out.ok = true; done();
  }
} catch (e) { out.ok = false; out.err = String(e && e.message || e).slice(0, 500); out.eps = epLog; done(); }
</script>`;
const srv = http.createServer((req, res) => {
  const u = decodeURIComponent(req.url.split('?')[0]);
  const hdr = { 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp', 'Cross-Origin-Resource-Policy': 'same-origin' };
  if (u === '/') { res.writeHead(200, { ...hdr, 'Content-Type': 'text/html' }); return res.end(page); }
  const k = Object.keys(roots).find((p) => u.startsWith(p)); if (!k) { res.writeHead(404); return res.end(); }
  const f = path.join(roots[k], u.slice(k.length)); if (!fs.existsSync(f)) { res.writeHead(404); return res.end(); }
  const st = fs.statSync(f); res.writeHead(200, { ...hdr, 'Content-Type': types[path.extname(f)] || 'application/octet-stream', 'Content-Length': st.size }); fs.createReadStream(f).pipe(res);
});
async function score(o) {
  const W = await import(REPO + '/scripts/wine-check.mjs');
  const words = (s) => W.normalizeText(s).split(' ').filter(Boolean).length;
  let errs = 0, n = 0; const per = {};
  for (const [k, c] of Object.entries(o.clips || {})) {
    c.words = words(c.hyp);
    if (k === 'silence') { per[k] = { words: c.words }; }
    else { const ref = fs.readFileSync(CLIPS[k][1], 'utf8'); const w = W.wer(ref, c.hyp); errs += w * words(ref); n += words(ref); per[k] = { wer: +w.toFixed(3), words: c.words }; }
    c.rtf = +(c.ms / 1000 / c.sec).toFixed(2); delete c.hyp;
  }
  o.pooledWer = n ? +(errs / n).toFixed(3) : null; o.per = per; return o;
}
app.whenReady().then(() => srv.listen(0, '127.0.0.1', () => {
  const w = new BrowserWindow({ show: false, webPreferences: { sandbox: true, offscreen: true } });
  w.webContents.on('console-message', async (e) => { const msg = e.message ?? ''; if (process.env.DEBUG) console.error('PAGE', String(msg).slice(0, 300)); if (String(msg).startsWith('RESULT ')) { const o = await score(JSON.parse(msg.slice(7))); console.log('RESULT ' + JSON.stringify(o)); app.exit(0); } });
  w.webContents.on('render-process-gone', (_e, d) => console.error('GONE', JSON.stringify(d)));
  w.loadURL(`http://127.0.0.1:${srv.address().port}/`);
  setTimeout(() => { console.log('RESULT {"ok":false,"err":"timeout"}'); app.exit(1); }, 3300000);
}));
