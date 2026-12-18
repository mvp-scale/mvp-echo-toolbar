/**
 * Packaged-exe smoke (CI and local verification): `--smoke-test --smoke-out=<file>`
 * [--smoke-wav=<16 kHz wav> --smoke-ref=<reference text>] [--smoke-models=<model cache root>].
 *
 * Runs inside the real app (packaged or not) with no window, no tray and no network. It checks that the
 * pieces a packaged build can lose are really there and really load: the registry, the bundled engines and
 * model, the sherpa-onnx-node addon (through the persistent host), the ORT WASM CPU worker rows, and that
 * ORT's files come from the app, not a CDN. It writes one JSON object and exits 0 only when every check
 * that ran passed. It never writes or logs dictated text (only word counts and overlap).
 */
const fs = require('fs');
const path = require('path');

const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9'\s]/g, ' ').replace(/'/g, '').replace(/\s+/g, ' ').trim();
const words = (s) => (norm(s) ? norm(s).split(' ') : []);
/** Share of reference words found in the hypothesis (a smoke overlap, not the WER the rows are judged on). */
function overlap(ref, hyp) {
  const r = words(ref);
  if (!r.length) return 0;
  const h = new Map();
  for (const w of words(hyp)) h.set(w, (h.get(w) || 0) + 1);
  let hit = 0;
  for (const w of r) { if (h.get(w) > 0) { hit++; h.set(w, h.get(w) - 1); } }
  return hit / r.length;
}

const arg = (argv, name) => {
  const a = argv.find((x) => x.startsWith(`--${name}=`));
  return a ? a.slice(name.length + 3) : '';
};

async function run({ app, argv, resourcesPath }) {
  const checks = {};
  const add = (name, ok, detail) => { checks[name] = { ok: !!ok, ...(detail ? { detail } : {}) }; };
  const guard = async (name, fn) => {
    try { await fn(); } catch (e) { add(name, false, String((e && e.message) || e).slice(0, 240)); }
  };
  const res = resourcesPath || process.resourcesPath || path.join(__dirname, '..', '..');
  const wav = arg(argv, 'smoke-wav');
  const refFile = arg(argv, 'smoke-ref');
  const models = arg(argv, 'smoke-models');
  const ref = refFile && fs.existsSync(refFile) ? fs.readFileSync(refFile, 'utf8') : '';

  const registry = require('../stt/model-registry');
  await guard('registry', async () => {
    const rows = registry.list();
    add('registry', rows.length >= 10, `${rows.length} rows`);
  });
  add('packaged', app.isPackaged, `isPackaged=${app.isPackaged} electron=${process.versions.electron}`);

  // Bundled engines and the bundled model: the registry names them, the local model manager finds them.
  const { LocalModelManager } = require('../stt/local-model-manager');
  const bundled = new LocalModelManager({ registry });
  const bundledId = bundled.getBundledModelId();
  const exe = bundled.getBinaryPath();
  const modelDir = bundled.getModelPath(bundledId);
  const bundledFiles = bundled.getModelFiles(bundledId);
  const cactus = path.join(res, 'cactus-bin', 'cactus.exe');
  const haveFiles = bundledFiles.length > 0 && bundledFiles.every((f) => fs.existsSync(f.path));
  add('bundled-assets', !!exe && fs.existsSync(exe) && fs.existsSync(cactus) && haveFiles,
    `sherpa exe ${!!exe && fs.existsSync(exe)}, cactus exe ${fs.existsSync(cactus)}, bundled model files ${haveFiles}`);

  // The sherpa-onnx-node addon: resolved from the unpacked folder, loadable, and decoding through the persistent host
  await guard('addon-load', async () => {
    const entry = require.resolve('sherpa-onnx-node');
    const platform = require.resolve(`sherpa-onnx-${process.platform === 'win32' ? 'win' : process.platform}-${process.arch}`);
    require('sherpa-onnx-node');
    // require.resolve answers with the virtual app.asar path; the file that must exist is the unpacked one.
    const real = (p) => p.replace(/app\.asar([\\/])/, 'app.asar.unpacked$1');
    const node = path.join(path.dirname(platform), 'sherpa-onnx.node');
    const onDisk = fs.existsSync(real(node));
    add('addon-load', onDisk, `${path.basename(path.dirname(platform))} .node ${onDisk ? 'present unpacked' : 'MISSING'}; entry ${path.basename(entry)}`);
  });
  if (wav && ref) {
    await guard('addon-decode', async () => {
      const ph = require('../stt/persistent-host');
      const row = registry.get(bundledId);
      const pool = new ph.PersistentHostPool({ log: () => {} });
      try {
        const ctx = {
          modelId: bundledId, loaderName: row.loader, binaryPath: exe, cwd: modelDir,
          args: [...bundledFiles.map((f) => `${f.arg}=${f.path}`), '--num-threads=2', wav],
        };
        const r = await pool.transcribe(wav, ctx);
        const st = pool.stateFor(bundledId);
        const ov = r && r.success ? overlap(ref, r.text) : 0;
        add('addon-decode', !!(r && r.success && r.persistent === true && ov >= 0.9), `persistent=${r && r.persistent} overlap=${ov.toFixed(2)} words=${words(r && r.text).length} state=${st && st.persistent}${st && st.fallbackReason ? ` fallback=${String(st.fallbackReason).slice(0, 100)}` : ''}`);
      } finally { try { await pool.dispose(); } catch { /* best effort */ } }
    });
    // One-shot bundled sherpa exe (the spawn-per-call path every CPU sherpa row uses)
    await guard('sherpa-exe-decode', async () => {
      const row = registry.get(bundledId);
      const loader = require('../stt/adapters/loaders').getLoader(row.loader);
      const r = await loader.transcribe(wav, { row, binaryPath: exe, cwd: modelDir, timeoutMs: 120000, files: bundledFiles });
      const ov = r && r.success ? overlap(ref, r.text) : 0;
      add('sherpa-exe-decode', ov >= 0.9, `overlap=${ov.toFixed(2)} words=${words(r && r.text).length}${r && r.error ? ` error=${String(r.error).slice(0, 100)}` : ''}`);
    });
  }

  // ORT-Web WASM CPU worker rows (no native binary): ORT files must come from this app, with a worker started from the app
  const ortRows = registry.list().filter((r) => ['fluid-mini-ort', 'cohere-ort'].includes(r.loader) && r.status === 'ready').map((r) => r.id);
  await guard('ort-assets', async () => {
    const ortWasm = require('../stt/adapters/loaders/ort-wasm-cpu');
    const e = ortWasm.resolveOrtEntry ? ortWasm.resolveOrtEntry() : null;
    if (!e) { add('ort-assets', false, 'ort-wasm-cpu does not export resolveOrtEntry'); return; }
    const wasm = fs.readdirSync(e.dist).filter((f) => /\.wasm$/.test(f));
    const local = !/^https?:/i.test(e.dist) && !/cdn\./i.test(e.dist);
    const unpacked = !app.isPackaged || /app\.asar\.unpacked/.test(e.dist);
    add('ort-assets', e.version === '1.30.0' && wasm.length > 0 && local && unpacked, `ort ${e.version}, ${wasm.length} wasm files, local=${local}, unpacked=${unpacked}`);
  });
  if (wav && ref && models) {
    for (const id of ortRows) {
      await guard(`ort-decode:${id}`, async () => {
        const manager = new LocalModelManager({ registry, modelsRoot: models });
        if (!manager.isModelDownloaded(id)) { add(`ort-decode:${id}`, false, 'model files not in the --smoke-models cache'); return; }
        const row = registry.get(id);
        const files = manager.getModelFiles(id);
        const loader = require('../stt/adapters/loaders').getLoader(row.loader);
        const r = await loader.transcribe(wav, { row, files, timeoutMs: 600000 });
        const h = await loader.getHealth({ row, files });
        const ov = r && r.success ? overlap(ref, r.text) : 0;
        add(`ort-decode:${id}`, !!(r && r.success) && ov >= 0.9 && h.ep === 'wasm', `overlap=${ov.toFixed(2)} words=${words(r && r.text).length} ep=${h.ep}${r && r.error ? ` error=${String(r.error).slice(0, 120)}` : ''}`);
      });
    }
  }

  const ok = Object.values(checks).every((c) => c.ok);
  return { ok, checks, electron: process.versions.electron, packaged: app.isPackaged, platform: `${process.platform}-${process.arch}` };
}

module.exports = { run, overlap };
