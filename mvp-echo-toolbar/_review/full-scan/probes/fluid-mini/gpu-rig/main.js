// Fluid Mini GPU probe on the ort-ab recipe: Electron + SwiftShader WebGPU (software adapter, NOT a Windows GPU).
// env: ORT_DIR ORT_BUNDLE MODE=gpu|wasm CACHE=<fluid-mini cache> CLIPS=ref,long,silence. Output: one RESULT json (counts only, no text).
const { app, BrowserWindow } = require('electron');
const http = require('http'); const fs = require('fs'); const path = require('path');
const REPO = path.resolve(__dirname, '../../../../..');
const CACHE = process.env.CACHE, MODE = process.env.MODE || 'gpu';
const CLIPS = { ref: REPO + '/test/fixtures/wine-ref/ref.wav', long: CACHE + '/long.wav', silence: null };
const want = (process.env.CLIPS || 'ref,silence').split(',');
const roots = { '/ort/': process.env.ORT_DIR + '/', '/core/': REPO + '/app/stt/adapters/loaders/', '/m/': CACHE + '/model/', '/clips/': '/', '/out/': CACHE + '/out/' };
const types = { '.mjs': 'text/javascript', '.js': 'text/javascript', '.wasm': 'application/wasm' };
const page = `<!doctype html><script type="importmap">{"imports":{"onnxruntime-web":"/ort/${process.env.ORT_BUNDLE}"}}</script>
<script type="module">
globalThis.__mvpAllowSoftwareGpu = true; /* TEST FLAG: this rig runs on SwiftShader (software); ort-device.ts refuses software adapters otherwise */
const MODE = ${JSON.stringify(MODE)}, WAVS = ${JSON.stringify(want.map((k) => ({ k, wav: CLIPS[k] })))};
const out = { mode: MODE, ort: ${JSON.stringify(process.env.ARM_LABEL)}, adapterKind: 'SwiftShader (software), not a Windows GPU', clips: {} };
const done = () => console.log('RESULT ' + JSON.stringify(out));
const get = async (u) => new Uint8Array(await (await fetch(u)).arrayBuffer());
async function loadWav(p) { const buf = await (await fetch('/clips' + p)).arrayBuffer(); const dv = new DataView(buf); let off = 12, data = null;
  while (off + 8 <= buf.byteLength) { const id = String.fromCharCode(...new Uint8Array(buf, off, 4)); const sz = dv.getUint32(off + 4, true);
    if (id === 'data') { const n = Math.min(sz, buf.byteLength - off - 8) >> 1; data = new Float32Array(n); for (let i = 0; i < n; i++) data[i] = dv.getInt16(off + 8 + 2 * i, true) / 32768; break; }
    off += 8 + sz + (sz & 1); } return data; }
const epLog = [];
try {
  const a = await navigator.gpu?.requestAdapter();
  out.adapter = a ? { f16: a.features.has('shader-f16'), maxStorageBinding: a.limits.maxStorageBufferBindingSize } : null;
  const mod = await import('onnxruntime-web'); const ort = mod.default || mod; out.ortVersion = ort.env.versions?.web;
  ort.env.wasm.wasmPaths = '/ort/'; ort.env.wasm.numThreads = 1;
  const gpu = MODE === 'gpu';
  const heavy = { executionProviders: [gpu ? 'webgpu' : 'wasm'], graphOptimizationLevel: 'all' }, cpu = { executionProviders: ['wasm'], graphOptimizationLevel: 'all' };
  const mk = async (b, o) => { epLog.push(o.executionProviders[0].name || o.executionProviders[0]); return ort.InferenceSession.create(b, o); };
  const core = await import('/core/fluid-mini-ort.mjs');
  const t0 = performance.now();
  // same order and options as app/renderer/app/webgpu/loaders/fluid-mini.ts createSession
  const encoder = await mk(await get('/m/encoder.onnx'), { ...heavy, externalData: [{ path: 'encoder.onnx.data', data: await get('/m/encoder.onnx.data') }] });
  const frontend = await mk(await get('/m/frontend.onnx'), heavy);
  const decoder = await mk(await get('/m/decoder.onnx'), cpu); const joint = await mk(await get('/m/joint.onnx'), cpu);
  const cfg = JSON.parse(new TextDecoder().decode(await get('/m/config.json')));
  if (gpu) { cfg.max_single_pass_seconds = 30; cfg.split_target_seconds = 22; cfg.split_search_seconds = 6; }
  const m = new core.FluidMiniModel({ ort, cfg, filters: core.parseNpy(await get('/m/mel_filters.npy')).data, tokenizer: new core.Tokenizer(JSON.parse(new TextDecoder().decode(await get('/m/tokenizer.json'))), cfg), sessions: { frontend, encoder, decoder, joint } });
  out.loadMs = Math.round(performance.now() - t0); out.eps = epLog; out.webgpuDeviceSet = !!ort.env.webgpu?.device;
  for (const { k, wav } of WAVS) {
    const au = wav ? await loadWav(wav) : new Float32Array(48000); const t = performance.now();
    const r = await m.transcribe(au, 16000);
    out.clips[k] = { hyp: r.text || '', ms: Math.round(performance.now() - t), sec: au.length / 16000, metrics: Object.fromEntries(Object.entries(r.metrics || {}).map(([a, b]) => [a, Math.round(b)])) };
  }
  out.refHyp = { ref: await (await fetch('/out/ref.hyp.txt')).text(), long: await (await fetch('/out/long.hyp.txt')).text() };
  out.ok = true; done();
} catch (e) { out.ok = false; out.err = String(e && e.message || e).slice(0, 500); out.eps = epLog; done(); }
</script>`;
const srv = http.createServer((req, res) => {
  const u = decodeURIComponent(req.url.split('?')[0]);
  const hdr = { 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp', 'Cross-Origin-Resource-Policy': 'same-origin' };
  if (u === '/') { res.writeHead(200, { ...hdr, 'Content-Type': 'text/html' }); return res.end(page); }
  const k = Object.keys(roots).find((p) => u.startsWith(p)); const f = k && path.join(roots[k], u.slice(k.length));
  if (!f || !fs.existsSync(f)) { res.writeHead(404); return res.end(); }
  const st = fs.statSync(f); res.writeHead(200, { ...hdr, 'Content-Type': types[path.extname(f)] || 'application/octet-stream', 'Content-Length': st.size }); fs.createReadStream(f).pipe(res);
});
function wer(r, h) { const d = Array.from({ length: r.length + 1 }, (_, i) => [i, ...Array(h.length).fill(0)]); for (let j = 0; j <= h.length; j++) d[0][j] = j;
  for (let i = 1; i <= r.length; i++) for (let j = 1; j <= h.length; j++) d[i][j] = Math.min(d[i-1][j] + 1, d[i][j-1] + 1, d[i-1][j-1] + (r[i-1] === h[j-1] ? 0 : 1)); return r.length ? d[r.length][h.length] / r.length : 0; }
const W = (s) => s.trim().split(/\s+/).filter(Boolean);
function score(o) { const rh = o.refHyp || {}; for (const [k, c] of Object.entries(o.clips || {})) { c.words = W(c.hyp).length; if (rh[k] !== undefined) { c.werVsPython = +wer(W(rh[k]), W(c.hyp)).toFixed(4); c.identicalToPython = c.hyp.trim() === rh[k].trim(); } c.rtf = +(c.ms / 1000 / c.sec).toFixed(2); delete c.hyp; } delete o.refHyp; return o; }
app.whenReady().then(() => srv.listen(0, '127.0.0.1', () => {
  const w = new BrowserWindow({ show: false, webPreferences: { sandbox: true, offscreen: true } });
  w.webContents.on('console-message', (e) => { const msg = String(e.message ?? ''); if (msg.startsWith('RESULT ')) { console.log('RESULT ' + JSON.stringify(score(JSON.parse(msg.slice(7))))); app.exit(0); } });
  w.loadURL(`http://127.0.0.1:${srv.address().port}/`);
  setTimeout(() => { console.log('RESULT {"ok":false,"err":"timeout"}'); app.exit(1); }, 3300000);
}));
