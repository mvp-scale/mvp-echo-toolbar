// Lane P rig: runs the REAL loader (app/renderer/app/webgpu/loaders/parakeet-js.ts, bundled by esbuild)
// in Electron 43 + SwiftShader WebGPU, ORT-Web from $ORT_DIR (1.30.0 webgpu bundle). NOT a Windows GPU.
// env: ORT_DIR, ORT_BUNDLE, MODE=gpu|wasm, VARIANT=fp32|fp16, CLIPS=ref,a,b,silence,long, WORK, LOADER (bundled js)
// Output: one RESULT json line: counts, WER and EP facts only; never transcript text.
const { app, BrowserWindow } = require('electron');
const http = require('http'); const fs = require('fs'); const path = require('path');
const REPO = path.resolve(__dirname, '../../../..');
const WORK = process.env.WORK, MODE = process.env.MODE || 'gpu', VARIANT = process.env.VARIANT || 'fp32';
const EV = '/tmp/probe-evalset';
const CLIPS = {
  ref: [REPO + '/test/fixtures/wine-ref/ref.wav', REPO + '/test/fixtures/wine-ref/ref.txt'],
  a: [EV + '/en_us-1671__row_000110.wav', EV + '/en_us-1671__row_000110.txt'],
  b: [EV + '/en_us-1852__row_000300.wav', EV + '/en_us-1852__row_000300.txt'],
  silence: [null, null],
};
const want = (process.env.CLIPS || 'ref,silence').split(',');
const M = WORK + '/models/redux/';
const roots = { '/ort/': process.env.ORT_DIR + '/', '/m/': M, '/clips/': '/', '/loader.mjs': process.env.LOADER };
const NOGPU = process.env.NOGPU === '1';
const types = { '.mjs': 'text/javascript', '.js': 'text/javascript', '.wasm': 'application/wasm' };
const wavs = want.map((k) => ({ k, wav: (CLIPS[k] || [])[0] || null }));
const page = `<!doctype html><script type="importmap">{"imports":{"onnxruntime-web":"/ort/${process.env.ORT_BUNDLE}"}}</script>
<script type="module">
const MODE = ${JSON.stringify(MODE)}, VARIANT = ${JSON.stringify(VARIANT)}, WAVS = ${JSON.stringify(wavs)};
const out = { mode: MODE, variant: VARIANT, loader: 'parakeet-js.ts (real) on Redux 4-bit', nogpu: NOGPU, adapterKind: 'SwiftShader (software), not a Windows GPU', isolated: self.crossOriginIsolated, clips: {} };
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
try {
  const a = await navigator.gpu?.requestAdapter();
  out.adapter = a ? { f16: a.features.has('shader-f16'), maxStorageBinding: a.limits.maxStorageBufferBindingSize } : null;
  const mod = await import('onnxruntime-web'); const ort = mod.default || mod; out.ortVersion = ort.env.versions?.web;
  ort.env.wasm.wasmPaths = location.origin + '/ort/';
  out.cdnRequests = []; const of = window.fetch; window.fetch = (u, ...r) => { if (/^https?:\/\/(?!127\.0\.0\.1|localhost)/.test(String(u))) out.cdnRequests.push(String(u).slice(0, 60)); return of(u, ...r); };
  const eps = []; const create = ort.InferenceSession.create.bind(ort.InferenceSession);
  let live = 0, maxLive = 0;
  ort.InferenceSession.create = async (m, o) => { eps.push((o.executionProviders || []).join('+')); live++; maxLive = Math.max(maxLive, live); try { return await create(m, o); } finally { live--; } };
  if (${JSON.stringify(NOGPU)}) { delete Navigator.prototype.gpu; }
  const { parakeetJs } = await import('/loader.mjs');
  const env = { backend: MODE === 'gpu' ? 'webgpu-hybrid' : 'wasm', encoderQuant: VARIANT, loss: { wasLost: async () => false }, watchGpuDevice: async () => {}, deviceAlive: async () => true, adopt: () => {}, onProgress: () => {} };
  const spec = { modelId: 'webgpu-parakeet-redux', loader: 'parakeet-js', variant: 'int4', urls: { encoderUrl: location.origin + '/m/encoder-model.onnx', decoderUrl: location.origin + '/m/decoder_joint-model.int8.onnx', tokenizerUrl: location.origin + '/m/vocab.txt' }, filenames: { encoder: 'encoder-model.onnx', decoder: 'decoder_joint-model.int8.onnx' }, loaderOptions: { encoderQuant: 'fp32' } };
  let t0 = performance.now();
  const r = await parakeetJs.load(spec, env);
  out.loadMs = Math.round(performance.now() - t0); out.eps = eps; out.modelEps = r.ok ? r.model.eps : null; out.webgpuDeviceSet = !!ort.env.webgpu?.device; out.maxConcurrentCreates = maxLive;
  if (!r.ok) { out.ok = false; out.refusal = { code: r.code, error: r.error }; done(); }
  else {
    for (const { k, wav } of WAVS) {
      let c;
      if (k === 'long') { const parts = []; for (const p of ${JSON.stringify([CLIPS.ref[0], CLIPS.a[0], CLIPS.b[0]])}) parts.push((await loadWav(p)).data); const n = parts.reduce((s, x) => s + x.length, 0); const d = new Float32Array(n); let o = 0; for (const x of parts) { d.set(x, o); o += x.length; } c = { data: d, rate: 16000 }; }
      else c = wav ? await loadWav(wav) : { data: new Float32Array(48000), rate: 16000 };
      t0 = performance.now(); const x = await r.model.transcribe(c.data, c.rate);
      out.clips[k] = { hyp: x.text, ms: Math.round(performance.now() - t0), sec: c.data.length / c.rate, metrics: x.metrics };
    }
    out.ok = true; done();
  }
} catch (e) { out.ok = false; out.err = String(e && e.message || e).slice(0, 500); done(); }
</script>`;
const srv = http.createServer((req, res) => {
  const u = decodeURIComponent(req.url.split('?')[0]);
  const hdr = { 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp', 'Cross-Origin-Resource-Policy': 'same-origin' };
  if (u === '/') { res.writeHead(200, { ...hdr, 'Content-Type': 'text/html' }); return res.end(page); }
  const k = Object.keys(roots).find((p) => u.startsWith(p)); if (!k) { res.writeHead(404); return res.end(); }
  const f = k === '/loader.mjs' ? roots[k] : path.join(roots[k], u.slice(k.length)); if (!fs.existsSync(f)) { res.writeHead(404); return res.end(); }
  const st = fs.statSync(f); res.writeHead(200, { ...hdr, 'Content-Type': types[path.extname(f)] || 'application/octet-stream', 'Content-Length': st.size }); fs.createReadStream(f).pipe(res);
});
async function score(o) {
  const W = await import(REPO + '/scripts/wine-check.mjs');
  const words = (s) => W.normalizeText(s).split(' ').filter(Boolean).length;
  let errs = 0, n = 0; const per = {};
  const refOf = (k) => k === 'long' ? ['ref', 'a', 'b'].map((x) => fs.readFileSync(CLIPS[x][1], 'utf8')).join(' ') : fs.readFileSync(CLIPS[k][1], 'utf8');
  for (const [k, c] of Object.entries(o.clips || {})) {
    c.words = words(c.hyp);
    if (k === 'silence') per[k] = { words: c.words };
    else { const ref = refOf(k); const w = W.wer(ref, c.hyp); if (k !== 'long') { errs += w * words(ref); n += words(ref); } per[k] = { wer: +w.toFixed(3), words: c.words, refWords: words(ref) }; }
    c.rtf = +(c.ms / 1000 / c.sec).toFixed(2); delete c.hyp;
  }
  o.pooledWer = n ? +(errs / n).toFixed(3) : null; o.per = per; return o;
}
app.whenReady().then(() => srv.listen(0, '127.0.0.1', () => {
  const w = new BrowserWindow({ show: false, webPreferences: { sandbox: true, offscreen: true } });
  w.webContents.on('console-message', async (e) => { const msg = e.message ?? ''; if (String(msg).startsWith('RESULT ')) { const o = await score(JSON.parse(msg.slice(7))); console.log('RESULT ' + JSON.stringify(o)); app.exit(0); } });
  w.loadURL(`http://127.0.0.1:${srv.address().port}/`);
  setTimeout(() => { console.log('RESULT {"ok":false,"err":"timeout"}'); app.exit(1); }, 1500000);
}));
