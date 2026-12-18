'use strict';
/**
 * `--gpu-lab`: the first-real-GPU ladder (wave 4, lane R; a4.md section E5). One command on a machine with a
 * real GPU; ONE JSON plus a short markdown table come out, under userData and on stdout, for the maintainer to
 * paste back.
 *
 *   1 probe        adapter, limits, features, our own gate's verdict
 *   2 control      v2 on a previously proven runtime, ONLY when --ort-control-dir is given (we do not bundle
 *                  1.24.1); otherwise recorded as "control not run"
 *   3 v2 @1.30.0   canary WER vs the reference text, silence, determinism, load ms, RTF
 *   4 differential default limits vs adapter-max limits, same clip: different text = the silent-zero bug (ORT #33755)
 *                  or a similar one is active, and the row fails loudly
 *   5 rows         Redux, Whistle fp16, Whistle fp32, Fluid Mini, Cohere, ONE engine at a time (a fresh window each)
 *   6 cycles       10 load/unload cycles of one engine; JS heap, performance.memory and process memory per cycle.
 *                  GPU memory (VRAM) is NOT visible to a page or to app metrics: read it in Task Manager.
 *
 * Each row stops at its first failing check and records the exact error; a failed or crashed row never aborts
 * the ladder. No transcript text is ever recorded: word counts, WER and a hash of the normalised text only.
 * A software adapter (SwiftShader) is allowed only with --software and the report says so in its label.
 *
 * Two halves: this file is pure (the ladder, the table, the file writing) except `createElectronRunner`, which drives
 * hidden windows running app/renderer/app/webgpu/gpu-lab.ts (bundled by scripts/gpu-lab.mjs).
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const SCHEMA = 'mvp-gpu-lab/1';
const MAX_WER = 0.3;
const DEFAULT_CYCLES = 10;

/** The registry row that carries `gpuLab: <key>`; no model id is written in this file. Missing = loud error. */
function labRow(key) {
  const r = require('../stt/model-registry').list().find((x) => x.gpuLab === key);
  if (!r) throw new Error(`the registry has no row with gpuLab "${key}"`);
  return r.id;
}

/** The step-5 plan. `rowId`/`variant` come from the registry; nothing here invents a model. */
const ROW_PLAN = Object.freeze([
  { key: 'redux', label: 'Redux', rowId: labRow('redux'), variant: null },
  { key: 'whistle-fp16', label: 'Whistle fp16', rowId: labRow('whistle'), variant: 'fp16' },
  { key: 'whistle-fp32', label: 'Whistle fp32', rowId: labRow('whistle'), variant: 'fp32' },
  { key: 'fluid-mini', label: 'Fluid Mini', rowId: labRow('fluid-mini'), variant: null },
  { key: 'cohere', label: 'Cohere', rowId: labRow('cohere'), variant: null },
]);
/** Parakeet v2 (steps 2-4): the shipped fp16 row. */
const V2 = Object.freeze({ key: 'v2', label: 'Parakeet v2', rowId: labRow('v2'), variant: 'fp16' });

function isGpuLab(argv = process.argv) { return argv.includes('--gpu-lab'); }

function parseLabArgs(argv = []) {
  const o = { software: false, ortControlDir: null, modelsDir: null, outDir: null, cycles: DEFAULT_CYCLES, rows: null, cycleRow: null, forceGpu: true, noV2: false, error: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]; const next = () => argv[++i];
    if (a === '--software') o.software = true;
    else if (a === '--ort-control-dir') o.ortControlDir = next();
    else if (a === '--models-dir') o.modelsDir = next();
    else if (a === '--out') o.outDir = next();
    else if (a === '--cycles') o.cycles = Number(next());
    else if (a === '--rows') o.rows = String(next()).split(',').filter(Boolean);
    else if (a === '--cycle-row') o.cycleRow = next();
    else if (a === '--no-force-gpu') o.forceGpu = false;
    else if (a === '--no-v2') o.noV2 = true; // steps 2-4 skipped (software-adapter checks: v2 takes tens of minutes there)
    else if (a === '--gpu-lab') { /* the flag itself */ }
    else if (a.startsWith('--') && !['--no-sandbox', '--disable-gpu-sandbox', '--enable-unsafe-webgpu', '--force_high_performance_gpu'].includes(a) && !/^--(use-|ozone)/.test(a)) o.error = `unknown option ${a}`;
  }
  if (!Number.isInteger(o.cycles) || o.cycles < 1 || o.cycles > 200) o.error = '--cycles must be a whole number from 1 to 200';
  return o;
}

// ── the pure ladder ───────────────────────────────────────────────────────────

const PASS = 'pass', FAIL = 'fail', NOT_RUN = 'not-run', CRASHED = 'crashed';

/** A renderer record -> a ladder result. No transcript text is copied; `rec` carries none. */
function resultFromRecord(rec) {
  if (!rec) return { state: FAIL, failedAt: 'run', error: 'the step returned nothing' };
  if (rec.crashed) return { state: CRASHED, failedAt: rec.failedAt || 'run', error: rec.error || 'the renderer process died' };
  const { ok, ...rest } = rec;
  return { state: ok ? PASS : FAIL, ...rest };
}

async function safely(fn) {
  try { return await fn(); } catch (e) { return { ok: false, failedAt: 'run', error: String((e && e.message) || e).slice(0, 400) }; }
}

/**
 * @param runner { probe(), files(rowId, variant), row({rowId, variant, limitsMode, ortDir}), cycles({rowId, variant, count}) }
 * @param opts { ortControlDir, rows, cycles, cycleRow, software }
 */
async function runLadder(runner, opts = {}) {
  const steps = {};
  const say = opts.progress || (() => {});
  const note = (k, v) => { steps[k] = v; say(`${k}: ${v && v.state}${v && v.failedAt ? ' at ' + v.failedAt : ''}`); return v; };
  const want = (k) => !opts.rows || opts.rows.includes(k);

  // 1 probe
  const probe = note('1-probe', resultFromRecord(await safely(() => runner.probe())));
  const adapterUsable = probe.state === PASS && probe.gate && probe.gate.passed;

  const runRow = async (r, limitsMode, ortDir) => {
    say(`${r.key} (${limitsMode}) starting`);
    const f = await safely(() => runner.files(r.rowId, r.variant));
    if (f && f.ok === false) return { state: NOT_RUN, reason: `model files not available: ${f.reason || f.error || 'unknown'}` };
    if (!adapterUsable) return { state: NOT_RUN, reason: `no usable GPU adapter (${(probe.gate && probe.gate.reason) || probe.error || 'probe failed'})` };
    return resultFromRecord(await safely(() => runner.row({ ...r, limitsMode, ortDir: ortDir || null })));
  };

  // 2 control
  if (opts.noV2) note('2-control', { state: NOT_RUN, reason: 'skipped by --no-v2' });
  else if (!opts.ortControlDir) note('2-control', { state: NOT_RUN, reason: 'control not run (no --ort-control-dir given)' });
  else note('2-control', { ...(await runRow(V2, 'adapter-max', opts.ortControlDir)), ortDir: opts.ortControlDir });

  // 3 v2 on the bundled ORT
  const v2 = note('3-v2-ort130', opts.noV2 ? { state: NOT_RUN, reason: 'skipped by --no-v2' } : await runRow(V2, 'adapter-max', null));
  const ctl = steps['2-control'];
  if (ctl.state === PASS && v2.textHash) v2.sameTextAsControl = ctl.textHash === v2.textHash;
  else if (ctl.state !== PASS) v2.sameTextAsControl = null;

  // 4 differential: default vs adapter-max (adapter-max is step 3's run, reused)
  if (v2.state !== PASS) {
    note('4-differential', { state: NOT_RUN, reason: `v2 did not pass step 3 (${v2.failedAt || v2.reason || v2.state})` });
  } else {
    const dflt = await runRow(V2, 'default', null);
    const d = { state: PASS, adapterMax: { textHash: v2.textHash, wer: v2.wer }, defaultLimits: dflt.state === PASS || dflt.textHash ? { state: dflt.state, textHash: dflt.textHash, wer: dflt.wer } : { state: dflt.state, failedAt: dflt.failedAt, error: dflt.error || dflt.reason } };
    if (!dflt.textHash) { d.state = FAIL; d.error = `the default-limits run produced no text: ${dflt.error || dflt.reason || dflt.state}`; }
    else if (dflt.textHash !== v2.textHash) { d.state = FAIL; d.error = 'DIFFERENT TEXT with default vs adapter-max limits: a limit-dependent bug (ORT #33755 or similar) is active on this machine'; }
    else d.identical = true;
    note('4-differential', d);
  }

  // 5 each other row, one engine at a time
  const rows = {};
  for (const r of ROW_PLAN) {
    if (!want(r.key)) { rows[r.key] = { state: NOT_RUN, reason: 'not in --rows' }; continue; }
    rows[r.key] = { label: r.label, rowId: r.rowId, variant: r.variant, ...(await runRow(r, 'adapter-max', null)) };
    say(`${r.key}: ${rows[r.key].state}${rows[r.key].failedAt ? ' at ' + rows[r.key].failedAt : ''}`);
  }
  note('5-rows', rows);

  // 6 cycles
  const count = opts.cycles || DEFAULT_CYCLES;
  const pick = opts.cycleRow
    ? [...ROW_PLAN, V2].find((r) => r.key === opts.cycleRow)
    : (ROW_PLAN.find((r) => rows[r.key] && rows[r.key].state === PASS) || (v2.state === PASS ? V2 : null));
  if (!pick) note('6-cycles', { state: NOT_RUN, reason: 'no engine passed its checks, so there is nothing safe to cycle' });
  else {
    // two modes: in one page (leaks and device reuse show) and one fresh window per cycle (how the app unloads: the worker ends)
    const inPage = await safely(() => runner.cycles({ rowId: pick.rowId, variant: pick.variant, count, fresh: false }));
    const fresh = await safely(() => runner.cycles({ rowId: pick.rowId, variant: pick.variant, count, fresh: true }));
    const a = summariseCycles(inPage); const b = summariseCycles(fresh);
    note('6-cycles', { engine: pick.key, ...a, freshWindow: b, state: a.state === PASS && b.state === PASS ? PASS : FAIL, gpuMemory: 'not visible to the page or to app metrics; read the GPU memory column in Task Manager while this runs' });
  }
  return steps;
}

/** Cycle samples -> growth numbers. A load that fails inside the loop ends it and says so. */
function summariseCycles(c) {
  if (!c || c.ok === false && !Array.isArray(c.cycles)) return { state: FAIL, error: (c && c.error) || 'cycles returned nothing', cycles: [] };
  const cycles = c.cycles || [];
  const done = cycles.filter((x) => x.ok).length;
  const heap = cycles.map((x) => x.usedJSHeapSize).filter((n) => Number.isFinite(n));
  const rss = cycles.map((x) => x.rendererWorkingSetKB).filter((n) => Number.isFinite(n));
  const gpuProc = cycles.map((x) => x.gpuProcessWorkingSetKB).filter((n) => Number.isFinite(n));
  const g = (a) => (a.length >= 2 ? a[a.length - 1] - a[0] : null);
  const failed = cycles.find((x) => !x.ok);
  return {
    state: done === (c.requested || cycles.length) && done > 0 ? PASS : FAIL,
    requested: c.requested || cycles.length, completed: done,
    error: failed ? `cycle ${failed.n} failed: ${failed.error}` : (c.error || null),
    jsHeapGrowthBytes: g(heap), rendererWorkingSetGrowthKB: g(rss), gpuProcessWorkingSetGrowthKB: g(gpuProc),
    hadDispose: cycles.length ? !!cycles[0].hadDispose : null,
    cycles,
  };
}

function buildReport({ steps, probeMeta, opts, startedAt, finishedAt }) {
  const label = opts.software ? 'SOFTWARE adapter (SwiftShader): proves the code path only, NOT a real GPU' : 'real adapter as reported by the probe';
  const rows = steps['5-rows'] || {};
  const states = [steps['3-v2-ort130'], steps['4-differential'], ...Object.values(rows)].map((s) => s && s.state);
  return {
    schema: SCHEMA, label, software: !!opts.software,
    app: probeMeta.appVersion, electron: probeMeta.electron, ort_web_bundled: probeMeta.ortWeb, platform: `${probeMeta.platform} ${probeMeta.arch}`,
    startedAt, finishedAt, maxWer: MAX_WER, steps,
    summary: { pass: states.filter((s) => s === PASS).length, fail: states.filter((s) => s === FAIL).length, crashed: states.filter((s) => s === CRASHED).length, notRun: states.filter((s) => s === NOT_RUN).length },
  };
}

const cell = (v) => (v === null || v === undefined ? '-' : String(v));
function rowLine(name, s) {
  if (!s) return `| ${name} | not-run | - | - | - | - | - | - |`;
  if (s.state === NOT_RUN) return `| ${name} | not-run | - | - | - | - | - | ${s.reason || ''} |`;
  const err = s.state === PASS ? '' : `${s.failedAt || ''}: ${s.error || ''}`.slice(0, 160).replace(/\|/g, '/');
  return `| ${name} | ${s.state} | ${cell(s.loadMs)} | ${cell(s.wer)} | ${cell(s.decodeRtf)} | ${cell(s.silenceWords)} | ${cell(s.deterministic)} | ${err} |`;
}

function renderMarkdown(report) {
  const st = report.steps; const p = st['1-probe'] || {};
  const L = [];
  L.push(`# GPU lab (${report.schema}) ${report.software ? '[SOFTWARE ADAPTER, NOT A REAL GPU]' : ''}`);
  L.push(`app ${cell(report.app)}, electron ${cell(report.electron)}, bundled ORT-Web ${cell(report.ort_web_bundled)}, ${report.platform}`);
  L.push(`adapter: ${p.adapter ? `${p.adapter.vendor} / ${p.adapter.architecture} / ${p.adapter.description} (fallback=${cell(p.adapter.fallback)})` : cell(p.error)}; shader-f16=${cell(p.shaderF16)}; maxStorageBufferBindingSize=${p.limits ? p.limits.maxStorageBufferBindingSize : '-'}; maxBufferSize=${p.limits ? p.limits.maxBufferSize : '-'}; our gate: ${p.gate ? (p.gate.passed ? 'passed' : 'REFUSED: ' + p.gate.reason) : '-'}`);
  L.push('');
  L.push('| step | state | load ms | WER | decode RTF | silence words | deterministic | note |');
  L.push('|---|---|---|---|---|---|---|---|');
  L.push(rowLine('2 control (v2, other ORT)', st['2-control']));
  L.push(rowLine('3 v2 on 1.30.0', st['3-v2-ort130']) + (st['3-v2-ort130'] && st['3-v2-ort130'].sameTextAsControl != null ? ` same text as control: ${st['3-v2-ort130'].sameTextAsControl}` : ''));
  const d = st['4-differential'];
  L.push(`| 4 differential (default vs adapter-max) | ${d ? d.state : 'not-run'} | - | - | - | - | ${d && d.identical ? 'identical' : '-'} | ${d ? (d.error || d.reason || '') : ''} |`);
  for (const r of ROW_PLAN) L.push(rowLine(`5 ${r.label}`, (st['5-rows'] || {})[r.key]));
  const c = st['6-cycles'];
  L.push('');
  if (!c || c.state === NOT_RUN) L.push(`Step 6 cycles: not-run (${c ? c.reason : ''})`);
  else {
    const line = (tag, x) => `Step 6 cycles ${tag} (${c.engine}): ${x.state}, ${x.completed}/${x.requested} done, JS heap growth ${cell(x.jsHeapGrowthBytes)} B, renderer working-set growth ${cell(x.rendererWorkingSetGrowthKB)} KB, GPU-process working-set growth ${cell(x.gpuProcessWorkingSetGrowthKB)} KB, dispose API: ${cell(x.hadDispose)}. ${x.error ? 'ERROR ' + x.error : ''}`;
    L.push(line('in one page', c)); if (c.freshWindow) L.push(line('fresh window each', c.freshWindow));
    L.push(`GPU memory (VRAM): ${c.gpuMemory}`);
  }
  L.push('');
  L.push(`summary: pass ${report.summary.pass}, fail ${report.summary.fail}, crashed ${report.summary.crashed}, not-run ${report.summary.notRun}. ${report.label}.`);
  return L.join('\n') + '\n';
}

function writeReport(dir, report, md, now = new Date()) {
  fs.mkdirSync(dir, { recursive: true });
  const stamp = now.toISOString().replace(/[:.]/g, '-');
  const jsonPath = path.join(dir, `gpu-lab-${stamp}.json`);
  const mdPath = path.join(dir, `gpu-lab-${stamp}.md`);
  fs.writeFileSync(jsonPath, JSON.stringify(report, null, 2));
  fs.writeFileSync(mdPath, md);
  return { jsonPath, mdPath };
}

// ── the real runner (Electron + hidden windows) ───────────────────────────────

/**
 * @param env { app, BrowserWindow, repo, bundlePath (esbuild bundle of gpu-lab.ts), modelsDir, software, ortControlDir }
 */
function createElectronRunner(env) {
  const { pathToFileURL } = require('url');
  const registry = require(path.join(env.repo, 'app/stt/model-registry'));
  const { buildLoadSpec } = require(path.join(env.repo, 'app/stt/adapters/loaders/webgpu-specs'));
  const { createModelServer } = require(path.join(env.repo, 'app/main/model-server'));
  const refDir = path.join(env.repo, 'test/fixtures/wine-ref');
  const wavB64 = fs.readFileSync(path.join(refDir, 'ref.wav')).toString('base64');
  const refText = fs.readFileSync(path.join(refDir, 'ref.txt'), 'utf8');
  const ortDist = path.join(env.repo, 'node_modules/onnxruntime-web/dist');
  let srv = null; const work = fs.mkdtempSync(path.join(os.tmpdir(), 'mvp-gpu-lab-'));
  const STEP_TIMEOUT_MS = 3 * 3600 * 1000;

  const bundleFor = (dir) => ['ort.webgpu.bundle.min.mjs', 'ort.bundle.min.mjs'].find((f) => fs.existsSync(path.join(dir, f)));

  async function server() { if (!srv) { srv = createModelServer({ dir: env.modelsDir }); await srv.start(); } return srv; }

  async function openWindow(ortDir) {
    const dir = ortDir || ortDist; const b = bundleFor(dir);
    if (!b) throw new Error(`no ORT-Web bundle (ort.webgpu.bundle.min.mjs or ort.bundle.min.mjs) in ${dir}`);
    const page = `<!doctype html><script type="importmap">{"imports":{"onnxruntime-web":${JSON.stringify(pathToFileURL(path.join(dir, b)).href)}}}</script>
<script type="module">
import ${JSON.stringify(pathToFileURL(env.bundlePath).href)};
const mod = await import('onnxruntime-web'); const ort = mod.default || mod;
ort.env.wasm.wasmPaths = ${JSON.stringify(pathToFileURL(dir).href + '/')};
globalThis.__gpuLabReady = true;
</script>`;
    const html = path.join(work, `page-${Date.now()}-${Math.random().toString(16).slice(2)}.html`);
    fs.writeFileSync(html, page);
    const w = new env.BrowserWindow({ show: false, webPreferences: { sandbox: false, offscreen: true } });
    w.__crash = null;
    if (process.env.MVP_GPU_LAB_DEBUG) w.webContents.on('console-message', (e) => process.stderr.write(`[page] ${String(e.message ?? '').slice(0, 300)}\n`));
    w.webContents.on('render-process-gone', (_e, d) => { w.__crash = `renderer process gone: ${d.reason}`; });
    await w.loadFile(html);
    for (let i = 0; i < 600 && !(await w.webContents.executeJavaScript('globalThis.__gpuLabReady === true').catch(() => false)); i++) await new Promise((r) => setTimeout(r, 100));
    return w;
  }

  /** Run `__gpuLab.<fn>(params)`; a dead renderer becomes a `crashed` record, a hang becomes a timeout failure. */
  async function call(w, fn, params, timeoutMs = STEP_TIMEOUT_MS) {
    const run = w.webContents.executeJavaScript(`globalThis.__gpuLab.${fn}(${JSON.stringify(params)})`);
    let timer;
    const dead = new Promise((_, rej) => { const t = setInterval(() => { if (w.__crash) { clearInterval(t); rej(new Error(w.__crash)); } }, 500); timer = t; });
    const late = new Promise((_, rej) => setTimeout(() => rej(new Error(`timeout after ${Math.round(timeoutMs / 1000)} s`)), timeoutMs));
    try { return await Promise.race([run, dead, late]); }
    catch (e) { return { ok: false, crashed: !!w.__crash, failedAt: 'run', error: String((e && e.message) || e).slice(0, 400) }; }
    finally { clearInterval(timer); }
  }

  const rowOf = (rowId) => { const r = registry.get(rowId); if (!r) throw new Error(`registry has no row ${rowId}`); return r; };
  const variantOf = (row, v) => v || row.defaultVariant;
  const quantOf = (v) => (['fp16', 'fp32', 'int8'].includes(v) ? v : 'fp32');

  return {
    async files(rowId, variant) {
      const row = rowOf(rowId); const v = variantOf(row, variant);
      const files = registry.filesFor(rowId, v);
      const missing = files.filter((f) => !f.store || !fs.existsSync(path.join(env.modelsDir, f.store)) || fs.statSync(path.join(env.modelsDir, f.store)).size !== f.bytes);
      return missing.length ? { ok: false, reason: `${missing.length} of ${files.length} file(s) not in ${env.modelsDir} (first: ${missing[0].name})` } : { ok: true };
    },
    async probe() {
      const w = await openWindow(null);
      try {
        const rec = await call(w, 'probe', { software: env.software }, 120000);
        let gpuInfo = null;
        try { const g = await env.app.getGPUInfo('basic'); gpuInfo = (g.gpuDevice || []).map((d) => ({ vendorId: d.vendorId, deviceId: d.deviceId, active: !!d.active, driverVersion: d.driverVersion || null })); } catch (e) { gpuInfo = { error: String(e && e.message || e) }; }
        return { ...rec, mainGpuInfo: gpuInfo };
      } finally { w.destroy(); }
    },
    async row({ rowId, variant, limitsMode, ortDir }) {
      const row = rowOf(rowId); const v = variantOf(row, variant); const s = await server();
      const built = buildLoadSpec(row, v, registry.filesFor(rowId, v), (f) => s.urlFor(f.store));
      if (!built.ok) return { ok: false, failedAt: 'spec', error: built.error };
      const w = await openWindow(ortDir);
      try { return { variant: v, ...(await call(w, 'rowStep', { spec: built.spec, quant: quantOf(v), limitsMode, software: env.software, wavB64, refText, maxWer: MAX_WER })) }; }
      finally { w.destroy(); }
    },
    async cycles({ rowId, variant, count, fresh }) {
      const row = rowOf(rowId); const v = variantOf(row, variant); const s = await server();
      const built = buildLoadSpec(row, v, registry.filesFor(rowId, v), (f) => s.urlFor(f.store));
      if (!built.ok) return { ok: false, requested: count, cycles: [], error: built.error };
      let w = await openWindow(null); const cycles = [];
      const metrics = () => {
        const m = env.app.getAppMetrics(); const pid = w.webContents.getOSProcessId();
        const r = m.find((x) => x.pid === pid); const g = m.find((x) => x.type === 'GPU');
        return { rendererWorkingSetKB: r ? r.memory.workingSetSize : null, gpuProcessWorkingSetKB: g ? g.memory.workingSetSize : null };
      };
      try {
        for (let n = 1; n <= count; n++) {
          if (fresh && n > 1) { w.destroy(); w = await openWindow(null); }
          const rec = await call(w, 'cycleStep', { spec: built.spec, quant: quantOf(v), limitsMode: 'adapter-max', software: env.software, wavB64, refText, maxWer: MAX_WER });
          cycles.push({ n, ok: !!rec.ok, error: rec.error || null, loadMs: rec.loadMs, hadDispose: rec.hadDispose, usedJSHeapSize: rec.memory && rec.memory.usedJSHeapSize, totalJSHeapSize: rec.memory && rec.memory.totalJSHeapSize, ...metrics() });
          if (!rec.ok) break;
        }
      } finally { w.destroy(); }
      return { ok: cycles.length === count && cycles.every((c) => c.ok), requested: count, cycles };
    },
    async close() { try { srv && srv.close && srv.close(); } catch { /* ignore */ } fs.rmSync(work, { recursive: true, force: true }); },
  };
}

/** Electron entry, called by scripts/gpu-lab-rig/main.js (scripts/gpu-lab.mjs builds the bundle) and by main-simple's --gpu-lab flag. */
async function runFromElectron(argv = process.argv.slice(2), electron = require('electron')) {
  const { app, BrowserWindow } = electron;
  const opts = parseLabArgs(argv);
  const bundlePath = process.env.MVP_GPU_LAB_BUNDLE || path.join(__dirname, 'gpu-lab-bundle.mjs');
  const repo = path.resolve(__dirname, '../..');
  const log = (s) => process.stdout.write(s + '\n');
  if (opts.error) { log(`gpu-lab: ${opts.error}`); app.exit(2); return; }
  if (!bundlePath || !fs.existsSync(bundlePath)) { log('gpu-lab: renderer bundle missing (run through scripts/gpu-lab.mjs, which builds it)'); app.exit(2); return; }
  app.on('window-all-closed', () => { /* the lab opens one window per step: closing one must not quit the app */ });
  await app.whenReady();
  const modelsDir = opts.modelsDir || process.env.MVP_TEST_MODELS_DIR || path.join(os.homedir(), '.cache', 'mvp-echo-test-models');
  const outDir = opts.outDir || path.join(app.getPath('userData'), 'gpu-lab');
  const runner = createElectronRunner({ app, BrowserWindow, repo, bundlePath, modelsDir, software: opts.software, ortControlDir: opts.ortControlDir });
  const startedAt = new Date().toISOString();
  let code = 0;
  try {
    const steps = await runLadder(runner, { ...opts, progress: (m) => log(`[gpu-lab ${new Date().toISOString().slice(11, 19)}] ${m}`) });
    const pkg = require(path.join(repo, 'package.json'));
    const report = buildReport({ steps, probeMeta: { appVersion: pkg.version, electron: process.versions.electron, ortWeb: require(path.join(repo, 'node_modules/onnxruntime-web/package.json')).version, platform: process.platform, arch: process.arch }, opts, startedAt, finishedAt: new Date().toISOString() });
    const md = renderMarkdown(report);
    const files = writeReport(outDir, report, md);
    log(md); log(`json: ${files.jsonPath}`); log(`table: ${files.mdPath}`);
    log('RESULT ' + JSON.stringify({ jsonPath: files.jsonPath, summary: report.summary, software: report.software }));
  } catch (e) { log(`gpu-lab: failed: ${String((e && e.message) || e)}`); code = 1; }
  finally { await runner.close(); app.exit(code); }
}

module.exports = {
  SCHEMA, MAX_WER, ROW_PLAN, V2, PASS, FAIL, NOT_RUN, CRASHED,
  isGpuLab, parseLabArgs, runLadder, summariseCycles, buildReport, renderMarkdown, writeReport,
  createElectronRunner, runFromElectron,
};

