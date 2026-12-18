// Generic GPU-row rig for `npm run verify-rows`. Electron 43 + SwiftShader (a SOFTWARE WebGPU adapter, never a real
// GPU). What matches the app: the app's own loaders/index.ts (bundled by esbuild), the ORT-Web /webgpu bundle from
// node_modules (must be 1.30.0), a file:// page, the app's loopback model server, and the load spec built by the
// app's own webgpu-specs builder from the shipped registry row. One call sequence for every row:
//   load -> transcribe(ref) as warm-up -> transcribe(ref) (WER) -> transcribe(ref) (determinism) -> 3 s of silence.
// Output: one RESULT line with counts, WER and EP facts. Never transcript text.
// env: MVP_RIG_LOADERS (bundled loaders .mjs), MVP_RIG_CACHE (model cache root), MVP_RIG_OUT (page dir), MVP_RIG_ROW, MVP_RIG_VARIANT
const { app, BrowserWindow } = require('electron');
const fs = require('fs'); const path = require('path'); const { pathToFileURL } = require('url');
const REPO = path.resolve(__dirname, '../..');
const { MVP_RIG_LOADERS: LOADERS, MVP_RIG_CACHE: CACHE, MVP_RIG_OUT: OUT, MVP_RIG_ROW: ROW, MVP_RIG_VARIANT: VARIANT } = process.env;
const ORT_DIR = path.join(REPO, 'node_modules/onnxruntime-web/dist');
const registry = require(path.join(REPO, 'app/stt/model-registry'));
const { buildLoadSpec } = require(path.join(REPO, 'app/stt/adapters/loaders/webgpu-specs'));
const { createModelServer } = require(path.join(REPO, 'app/main/model-server'));
const row = registry.get(ROW);
const wavBytes = fs.readFileSync(path.join(REPO, 'test/fixtures/wine-ref/ref.wav'));
const refText = fs.readFileSync(path.join(REPO, 'test/fixtures/wine-ref/ref.txt'), 'utf8');
const fail = (msg) => { console.log('RESULT ' + JSON.stringify({ ok: false, err: String(msg).slice(0, 400) })); app.exit(1); };

app.whenReady().then(async () => {
  try {
    const srv = createModelServer({ dir: CACHE });
    await srv.start();
    const built = buildLoadSpec(row, VARIANT, registry.filesFor(row.id, VARIANT), (f) => srv.urlFor(f.store));
    if (!built.ok) return fail(`spec ${VARIANT}: ${built.error}`);
    const quant = ['fp16', 'fp32', 'int8'].includes(VARIANT) ? VARIANT : 'fp32';
    const page = `<!doctype html><script type="importmap">{"imports":{"onnxruntime-web":${JSON.stringify(pathToFileURL(path.join(ORT_DIR, 'ort.webgpu.bundle.min.mjs')).href)}}}</script>
<script type="module">
const SPEC = ${JSON.stringify(built.spec)}, WAV = ${JSON.stringify(wavBytes.toString('base64'))}, QUANT = ${JSON.stringify(quant)};
const out = { origin: location.protocol, adapterKind: 'SwiftShader (software), not a real GPU', isolated: self.crossOriginIsolated, variant: SPEC.variant };
const done = () => console.log('RESULT ' + JSON.stringify(out));
try {
  const mod = await import('onnxruntime-web'); const ort = mod.default || mod; out.ortVersion = ort.env.versions && ort.env.versions.web;
  globalThis.ort = globalThis.ort || ort;
  ort.env.wasm.wasmPaths = ${JSON.stringify(pathToFileURL(ORT_DIR).href + '/')};
  const a = await navigator.gpu.requestAdapter(); out.adapter = a ? { f16: a.features.has('shader-f16') } : null;
  globalThis.__mvpAllowSoftwareGpu = true; /* labelled software: the gate refuses SwiftShader otherwise */
  let deviceSupplied = false; const eps = []; const create = ort.InferenceSession.create.bind(ort.InferenceSession);
  ort.InferenceSession.create = async (m, o) => { if (((o && o.executionProviders) || []).some((e) => e && e.name === 'webgpu' && e.device)) deviceSupplied = true; eps.push(((o && o.executionProviders) || []).map((e) => (e && e.name) || e).join('+')); return create(m, o); };
  const { getLoader } = await import(${JSON.stringify(pathToFileURL(LOADERS).href)});
  const loader = getLoader(SPEC.loader);
  if (!loader) { out.ok = false; out.err = 'no loader ' + SPEC.loader; done(); }
  else {
    const env = { backend: 'webgpu-hybrid', encoderQuant: QUANT, loss: { wasLost: async () => false }, watchGpuDevice: async () => {}, deviceAlive: async () => true, adopt: () => {}, onProgress: () => {} };
    const t0 = performance.now();
    const r = await loader.load(SPEC, env);
    out.loadMs = Math.round(performance.now() - t0); out.eps = eps;
    if (!r.ok) { out.ok = false; out.refusal = { code: r.code, error: r.error }; done(); }
    else {
      const m = r.model;
      out.executionProviders = m.executionProviders || m.eps || null;
      out.webgpuDeviceSet = !!(ort.env.webgpu && ort.env.webgpu.device) || deviceSupplied; /* ORT 1.30.0 leaves env.webgpu.device unset when handed one; the loaders prove use with assertSessionOnDevice */
      const dv = new DataView(Uint8Array.from(atob(WAV), (c) => c.charCodeAt(0)).buffer); let off = 12, data = null;
      while (off + 8 <= dv.byteLength) { const id = String.fromCharCode(dv.getUint8(off), dv.getUint8(off + 1), dv.getUint8(off + 2), dv.getUint8(off + 3)); const sz = dv.getUint32(off + 4, true);
        if (id === 'data') { const n = sz >> 1; data = new Float32Array(n); for (let i = 0; i < n; i++) data[i] = dv.getInt16(off + 8 + 2 * i, true) / 32768; break; } off += 8 + sz + (sz & 1); }
      out.refSec = data.length / 16000;
      await m.transcribe(data, 16000); // warm-up call, discarded
      const t1 = performance.now();
      const x = await m.transcribe(data, 16000);
      out.decodeMs = Math.round(performance.now() - t1);
      const y = await m.transcribe(data, 16000);
      const s = await m.transcribe(new Float32Array(48000), 16000);
      out.hyp = x.text; out.hyp2 = y.text; out.silenceHyp = s.text; out.ok = true; done();
    }
  }
} catch (e) { out.ok = false; out.err = String((e && e.message) || e).slice(0, 400); done(); }
</script>`;
    fs.mkdirSync(OUT, { recursive: true });
    const html = path.join(OUT, 'page.html'); fs.writeFileSync(html, page);
    const w = new BrowserWindow({ show: false, webPreferences: { sandbox: true, offscreen: true } });
    w.webContents.on('console-message', async (e) => {
      const msg = String(e.message ?? '');
      if (!msg.startsWith('RESULT ')) return;
      const o = JSON.parse(msg.slice(7));
      const W = await import(pathToFileURL(path.join(REPO, 'scripts/wine-check.mjs')).href);
      const norm = (t) => W.normalizeText(t || '');
      const words = (t) => norm(t).split(' ').filter(Boolean).length;
      if (o.ok) {
        o.wer = +W.wer(refText, o.hyp).toFixed(3); o.words = words(o.hyp); o.silenceWords = words(o.silenceHyp);
        o.deterministic = norm(o.hyp) === norm(o.hyp2); o.rtf = +(o.decodeMs / 1000 / o.refSec).toFixed(2);
      }
      delete o.hyp; delete o.hyp2; delete o.silenceHyp;
      console.log('RESULT ' + JSON.stringify(o)); srv.close && srv.close(); app.exit(0);
    });
    w.loadFile(html);
    setTimeout(() => fail('timeout'), 3 * 3600 * 1000 - 60000);
  } catch (e) { fail(e.message || e); }
});
