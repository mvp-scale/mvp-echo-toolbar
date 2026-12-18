// Real-path rig for the Fluid Mini GPU loader (run by test/realpath/fluid-mini.realpath.mjs).
// The page is a file:// page (the app's origin); the REAL loader (fluid-mini.ts, bundled by esbuild) imports
// onnxruntime-web through an import map to the repo's pinned 1.30.0 /webgpu bundle; model files come from a
// loopback http server under the registry's keys. SwiftShader = a software WebGPU adapter, NOT a Windows GPU.
// env: REPO ORT_DIR LOADER FILES(json key->abs path) CLIPS(csv). Output: one RESULT json line, counts only, never text.
const { app, BrowserWindow } = require('electron');
const http = require('http'); const fs = require('fs'); const os = require('os'); const path = require('path');
const { pathToFileURL } = require('url');
const REPO = process.env.REPO, ORT_DIR = process.env.ORT_DIR, LOADER = process.env.LOADER;
const FILES = JSON.parse(process.env.FILES); const want = (process.env.CLIPS || 'ref,silence').split(',');
const CLIPS = { ref: REPO + '/test/fixtures/wine-ref/ref.wav', silence: null };
const ortUrl = pathToFileURL(path.join(ORT_DIR, 'ort.webgpu.bundle.min.mjs')).href;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mvp-fm-realpath-'));
const page = path.join(tmp, 'page.html');
const wavs = want.map((k) => ({ k, wav: CLIPS[k] }));
fs.writeFileSync(page, `<!doctype html><script type="importmap">{"imports":{"onnxruntime-web":${JSON.stringify(ortUrl)}}}</script>
<script type="module">
globalThis.__mvpAllowSoftwareGpu = true; /* TEST FLAG: this rig runs on SwiftShader (software); ort-device.ts refuses software adapters otherwise */
const KEYS = ${JSON.stringify(Object.keys(FILES))}, WAVS = ${JSON.stringify(wavs)}, LOADER = ${JSON.stringify(pathToFileURL(LOADER).href)}, WASM = ${JSON.stringify(pathToFileURL(ORT_DIR).href + '/')};
const out = { origin: location.protocol, adapterKind: 'SwiftShader (software), not a Windows GPU', clips: {} };
const done = () => console.log('RESULT ' + JSON.stringify(out));
const PORT = new URLSearchParams(location.search).get('port');
async function loadWav(k) { const buf = await (await fetch('http://127.0.0.1:' + PORT + '/clip/' + k)).arrayBuffer(); const dv = new DataView(buf); let off = 12, data = null;
  while (off + 8 <= buf.byteLength) { const id = String.fromCharCode(...new Uint8Array(buf, off, 4)); const sz = dv.getUint32(off + 4, true);
    if (id === 'data') { const n = Math.min(sz, buf.byteLength - off - 8) >> 1; data = new Float32Array(n); for (let i = 0; i < n; i++) data[i] = dv.getInt16(off + 8 + 2 * i, true) / 32768; break; }
    off += 8 + sz + (sz & 1); } return data; }
try {
  const a = await navigator.gpu?.requestAdapter(); out.adapter = a ? { f16: a.features.has('shader-f16') } : null;
  const mod = await import('onnxruntime-web'); const ort = mod.default || mod; out.ortVersion = ort.env.versions?.web;
  ort.env.wasm.wasmPaths = WASM; ort.env.wasm.numThreads = 1;
  const eps = []; const create = ort.InferenceSession.create.bind(ort.InferenceSession); let live = 0, maxLive = 0;
  ort.InferenceSession.create = async (m, o) => { eps.push(o.executionProviders.map((e) => e.name || e).join('+')); live++; maxLive = Math.max(maxLive, live); try { return await create(m, o); } finally { live--; } };
  const { fluidMini } = await import(LOADER);
  const env = (backend) => ({ backend, encoderQuant: 'fp32', loss: { wasLost: async () => false }, watchGpuDevice: async () => {}, deviceAlive: async () => true, adopt: () => {}, onProgress: () => {} });
  const spec = { modelId: 'webgpu-fluid-speech-mini', loader: 'fluid-mini', variant: 'fp32', urls: Object.fromEntries(KEYS.map((k) => [k, 'http://127.0.0.1:' + PORT + '/' + k])), filenames: { encoderDataUrl: 'encoder.onnx.data' }, loaderOptions: {} };
  const refusal = await fluidMini.load(spec, env('wasm')); out.wasmRefusal = { ok: refusal.ok, code: refusal.code }; out.createsAfterRefusal = eps.length;
  const t0 = performance.now(); const r = await fluidMini.load(spec, env('webgpu-hybrid')); out.loadMs = Math.round(performance.now() - t0);
  out.eps = eps; out.maxConcurrentCreates = maxLive; out.webgpuDevice = !!ort.env.webgpu?.device;
  if (!r.ok) { out.ok = false; out.refusal = { code: r.code, error: r.error }; done(); }
  else {
    out.modelEps = r.model.executionProviders;
    for (const { k, wav } of WAVS) { const au = wav ? await loadWav(k) : new Float32Array(48000); const t = performance.now();
      const x = await r.model.transcribe(au, 16000); out.clips[k] = { hyp: x.text, ms: Math.round(performance.now() - t), sec: au.length / 16000, encoderOnWebgpu: x.metrics.encoderOnWebgpu }; }
    out.ok = true; done();
  }
} catch (e) { out.ok = false; out.err = String(e && e.message || e).slice(0, 500); done(); }
</script>`);
const srv = http.createServer((req, res) => {
  const k = decodeURIComponent(req.url.split('?')[0]).slice(1); const f = k.startsWith('clip/') ? CLIPS[k.slice(5)] : FILES[k];
  const hdr = { 'Access-Control-Allow-Origin': '*' };
  if (!f || !fs.existsSync(f)) { res.writeHead(404, hdr); return res.end(); }
  res.writeHead(200, { ...hdr, 'Content-Type': 'application/octet-stream', 'Content-Length': fs.statSync(f).size }); fs.createReadStream(f).pipe(res);
});
async function score(o) {
  const W = await import(REPO + '/scripts/wine-check.mjs'); const words = (s) => W.normalizeText(s).split(' ').filter(Boolean).length;
  for (const [k, c] of Object.entries(o.clips || {})) { c.words = words(c.hyp);
    if (k === 'ref') { c.wer = +W.wer(fs.readFileSync(REPO + '/test/fixtures/wine-ref/ref.txt', 'utf8'), c.hyp).toFixed(4); }
    c.rtf = +(c.ms / 1000 / c.sec).toFixed(2); delete c.hyp; }
  return o;
}
app.whenReady().then(() => srv.listen(0, '127.0.0.1', () => {
  const w = new BrowserWindow({ show: false, webPreferences: { sandbox: true, offscreen: true } });
  w.webContents.on('console-message', async (e) => { const msg = String(e.message ?? ''); if (msg.startsWith('RESULT ')) { console.log('RESULT ' + JSON.stringify(await score(JSON.parse(msg.slice(7))))); app.exit(0); } });
  w.loadFile(page, { query: { port: String(srv.address().port) } });
  setTimeout(() => { console.log('RESULT {"ok":false,"err":"timeout"}'); app.exit(1); }, Number(process.env.RIG_TIMEOUT_MS || 2400000));
}));
