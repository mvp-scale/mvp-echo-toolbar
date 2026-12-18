// Real-path rig for the shipped Whistle GPU loader. Electron 43 + SwiftShader (SOFTWARE adapter,
// not a Windows GPU). What matches the app: the same loader source (bundled by esbuild), the same
// ORT /webgpu bundle from node_modules (1.30.0), a file:// page origin, the model files served by the
// app's own loopback model server, and the load spec built by the app's own webgpu-specs builder
// from the shipped registry row. Output: one RESULT line (counts, WER, EPs; never transcript text).
// env: MVP_RIG_LOADER (bundled loader .mjs), MVP_RIG_CACHE (model dir), MVP_RIG_OUT (page dir)
const { app, BrowserWindow } = require('electron');
const fs = require('fs'); const path = require('path'); const { pathToFileURL } = require('url');
const REPO = path.resolve(__dirname, '../../../../..');
const CACHE = process.env.MVP_RIG_CACHE, LOADER = process.env.MVP_RIG_LOADER, OUT = process.env.MVP_RIG_OUT;
const ORT_DIR = path.join(REPO, 'node_modules/onnxruntime-web/dist');
const registry = require(path.join(REPO, 'app/stt/model-registry'));
const { buildLoadSpec } = require(path.join(REPO, 'app/stt/adapters/loaders/webgpu-specs'));
const { createModelServer } = require(path.join(REPO, 'app/main/model-server'));
const row = registry.get('webgpu-whistle-gpu');
const wavBytes = fs.readFileSync(path.join(REPO, 'test/fixtures/wine-ref/ref.wav'));
const refText = fs.readFileSync(path.join(REPO, 'test/fixtures/wine-ref/ref.txt'), 'utf8');
const fail = (msg) => { console.log('RESULT ' + JSON.stringify({ ok: false, err: String(msg).slice(0, 400) })); app.exit(1); };

app.whenReady().then(async () => {
  try {
    const srv = createModelServer({ dir: CACHE });
    await srv.start();
    const specs = {};
    for (const variant of ['fp32', 'fp16']) {
      const files = registry.filesFor(row.id, variant);
      const r = buildLoadSpec(row, variant, files, (f) => srv.urlFor(f.store));
      if (!r.ok) return fail(`spec ${variant}: ${r.error}`);
      specs[variant] = r.spec;
    }
    const page = `<!doctype html><script type="importmap">{"imports":{"onnxruntime-web":${JSON.stringify(pathToFileURL(path.join(ORT_DIR, 'ort.webgpu.bundle.min.mjs')).href)}}}</script>
<script type="module">
globalThis.__mvpAllowSoftwareGpu = true; /* TEST FLAG: this rig runs on SwiftShader (software); ort-device.ts refuses software adapters otherwise */
const SPECS = ${JSON.stringify(specs)}, WAV = ${JSON.stringify(wavBytes.toString('base64'))};
const out = { origin: location.protocol, adapterKind: 'SwiftShader (software), not a Windows GPU', isolated: self.crossOriginIsolated };
const done = () => console.log('RESULT ' + JSON.stringify(out));
try {
  const mod = await import('onnxruntime-web'); const ort = mod.default || mod; out.ortVersion = ort.env.versions && ort.env.versions.web;
  ort.env.wasm.wasmPaths = ${JSON.stringify(pathToFileURL(ORT_DIR).href + '/')};
  const a = await navigator.gpu.requestAdapter(); out.adapter = a ? { f16: a.features.has('shader-f16') } : null;
  const eps = []; const create = ort.InferenceSession.create.bind(ort.InferenceSession);
  ort.InferenceSession.create = async (m, o) => { eps.push((o.executionProviders || []).map((e) => e.name || e).join('+')); return create(m, o); };
  const { whistleJs } = await import(${JSON.stringify(pathToFileURL(LOADER).href)});
  const env = (q) => ({ backend: 'webgpu-hybrid', encoderQuant: q, loss: { wasLost: async () => false }, watchGpuDevice: async () => {}, deviceAlive: async () => true, adopt: () => {}, onProgress: () => {} });
  const r16 = await whistleJs.load(SPECS.fp16, env('fp16'));
  out.fp16 = r16.ok ? { ok: true } : { ok: false, code: r16.code };
  const t0 = performance.now();
  const r = await whistleJs.load(SPECS.fp32, env('fp32'));
  out.loadMs = Math.round(performance.now() - t0); out.eps = eps.slice();
  if (!r.ok) { out.ok = false; out.refusal = { code: r.code, error: r.error }; done(); }
  else {
    out.executionProviders = r.model.executionProviders; out.encoderPrecision = r.model.encoderPrecision;
    out.webgpuDeviceSet = !!ort.env.webgpu.device;
    const dv = new DataView(Uint8Array.from(atob(WAV), (c) => c.charCodeAt(0)).buffer); let off = 12, data = null;
    while (off + 8 <= dv.byteLength) { const id = String.fromCharCode(dv.getUint8(off), dv.getUint8(off + 1), dv.getUint8(off + 2), dv.getUint8(off + 3)); const sz = dv.getUint32(off + 4, true);
      if (id === 'data') { const n = sz >> 1; data = new Float32Array(n); for (let i = 0; i < n; i++) data[i] = dv.getInt16(off + 8 + 2 * i, true) / 32768; break; } off += 8 + sz + (sz & 1); }
    const x = await r.model.transcribe(data, 16000);
    out.hyp = x.text; out.refSec = data.length / 16000; out.metrics = x.metrics;
    const s = await r.model.transcribe(new Float32Array(48000), 16000); out.silenceHyp = s.text;
    // Differential canary (A2 detector), software adapter: the same clip with the DEFAULT device limits must give the same normalised text.
    { const norm = (t) => String(t).toLowerCase().replace(/[^a-z0-9' ]/g, ' ').split(/\s+/).filter(Boolean).join(' ');
      const r2 = await whistleJs.load({ ...SPECS.fp32, loaderOptions: { ...(SPECS.fp32.loaderOptions || {}), limitsMode: 'default' } }, env('fp32'));
      if (!r2.ok) { out.diff = { ran: false, error: r2.error }; } else {
        const y = await r2.model.transcribe(data, 16000);
        out.diff = { ran: true, same: norm(y.text) === norm(x.text), wordsMax: norm(x.text).split(' ').length, wordsDefault: norm(y.text).split(' ').length };
      } }
    out.ok = true; done();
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
      const words = (t) => W.normalizeText(t || '').split(' ').filter(Boolean).length;
      if (o.ok) { o.wer = +W.wer(refText, o.hyp).toFixed(3); o.words = words(o.hyp); o.silenceWords = words(o.silenceHyp); o.rtf = +(o.metrics ? (o.metrics.encodeMs + o.metrics.decodeMs) / 1000 / o.refSec : 0).toFixed(2); }
      delete o.hyp; delete o.silenceHyp;
      console.log('RESULT ' + JSON.stringify(o)); srv.close && srv.close(); app.exit(0);
    });
    w.loadFile(html);
    setTimeout(() => fail('timeout'), 600000);
  } catch (e) { fail(e.message || e); }
});
