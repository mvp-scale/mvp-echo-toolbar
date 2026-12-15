/**
 * Chain layer 3: the REAL Electron app, its REAL popup DOM, driven over CDP.
 * Not in the default gate (the glob `test/*.test.*` does not reach this folder);
 * run with `npm run app-check`. See scripts/app-check-lib.mjs for how it runs
 * headless on this box and scripts/app-check-main.js for the three adaptations.
 *
 * What is REAL: main process, preload, renderer windows, IPC, registry, installer,
 * selection controller, the Linux sherpa-onnx binary + ffmpeg + the bundled
 * Parakeet 110m model, downloads over loopback HTTP, a Chromium WebGPU adapter
 * (SwiftShader, software).
 * What is FAKE: model files (the real registry with every file scaled to <=64 KiB,
 * so a downloaded model is NOT loadable: that is the failure path under test),
 * the remote server (testkit/fake-remote.js), the tray (no display).
 * Honest limit: no GPU row can reach "loaded" here (no real GPU model files and
 * SwiftShader has no shader-f16); GPU rows are validated up to a clean load failure.
 */
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import * as L from '../../scripts/app-check-lib.mjs';

const require = createRequire(import.meta.url);
const { createFakeRemote } = require('../../testkit/fake-remote.js');
const REGISTRY = require('../../app/stt/model-registry.json');
const ROWS = REGISTRY.models.map((m) => m.id); // the 12 registry rows
// Rows that ship a runtime but no way to get a working model here must fail with one line and change nothing.
const BLOCKED = REGISTRY.models.filter((m) => ['unavailable', 'retired'].includes(m.status)).map((m) => m.id);
// The only rows whose load proof can pass on this box: Whistle through the (fake) Cactus runner.
// Redux installs from its (fake) official archive, but its scaled files are not ONNX, so sherpa
// refuses them: that is the clean-failure path, like Fluid Pro. GPU rows end the same way.
const LOADS = ['local-whistle'];
const ARCHIVE_ROWS = REGISTRY.models.filter((m) => Object.values(m.variants).some((v) => v.archive)).map((m) => m.id);
const missing = L.prerequisites();
const SHOTS = process.env.MVP_APPCHECK_SHOTS === '1';
const SHOT_DIR = path.join(L.ROOT, '_review/full-scan/mockups');
const REPORT = process.env.MVP_APPCHECK_REPORT || path.join(os.tmpdir(), 'mvp-app-check-report.json');
const SWIFTSHADER = ['--enable-unsafe-webgpu', '--use-webgpu-adapter=swiftshader', '--use-angle=swiftshader', '--enable-features=Vulkan,WebGPU', '--ignore-gpu-blocklist', '--disable-gpu-sandbox'];
const SAMPLE = path.join(L.ROOT, 'test/app-e2e/sample.wav');
const REF_WORDS = fs.readFileSync(path.join(L.ROOT, 'test/app-e2e/sample.txt'), 'utf8').toLowerCase().match(/[a-z']+/g);

const report = { timings: {}, matrix: [], gpu: {}, notes: [] };
const median = (a) => [...a].sort((x, y) => x - y)[a.length >> 1];
/** Screenshot of the popup (380x300 @2x), optionally with a row scrolled into view first. */
const shot = async (app, name, rowId) => {
  if (!SHOTS) return;
  await app.popup.eval(`(() => { const r = ${rowId ? `document.querySelector('[data-model-id=${JSON.stringify(rowId)}]')` : 'null'}; if (r) r.scrollIntoView({ block: 'center' }); ${rowId ? '' : "document.querySelectorAll('*').forEach((e) => { if (e.scrollTop && e.scrollHeight > e.clientHeight) e.scrollTop = 0; });"} })()`);
  await L.sleep(250);
  await app.screenshot(path.join(SHOT_DIR, `app-${name}.png`));
};

/** The picker as the user sees it, plus main's own view of the selection. */
async function snapshot(app) {
  const rows = await L.readRows(app);
  const sel = await app.popup.eval('window.electron.model.selection()');
  let saved = null;
  try { saved = JSON.parse(fs.readFileSync(path.join(app.userData, 'engine-state.json'), 'utf8')); } catch { /* not written yet */ }
  return { rows, sel, saved };
}

/** Wait until main has no pending job and every row is settled; return the snapshot. */
async function settle(app, { timeout = 45000 } = {}) {
  const end = Date.now() + timeout;
  for (;;) {
    const s = await snapshot(app);
    const jobs = Object.values(s.sel?.jobs || {});
    const busy = s.sel?.pending || jobs.some((j) => ['queued', 'downloading', 'verifying', 'loading'].includes(j.phase)) || s.rows.some((r) => r.pending);
    if (!busy) return s;
    if (Date.now() > end) throw new Error(`still busy after ${timeout} ms: ${JSON.stringify(s.sel)}`);
    await L.sleep(120);
  }
}

/** What must be true in EVERY settled state, whatever was clicked. */
function invariants(s, where) {
  const checked = s.rows.filter((r) => r.checked && r.id !== 'server-url');
  assert.strictEqual(checked.length, 1, `${where}: exactly one radio dot, got [${checked.map((r) => r.id)}]`);
  assert.strictEqual(checked[0].id, s.sel.active.modelId, `${where}: radio dot (${checked[0].id}) must equal the active model (${s.sel.active.modelId})`);
  if (s.saved) assert.strictEqual(s.saved.modelId, s.sel.active.modelId, `${where}: saved selection must equal the active model`);
  assert.ok(!s.rows.some((r) => r.pending), `${where}: no row may stay pending`);
  assert.ok(!s.sel.pending, `${where}: no pending selection may remain`);
  for (const r of s.rows) assert.ok(r.status.length <= 80, `${where}: ${r.id} status is one short line (${r.status.length} chars)`);
}

/** The invariants every row click must leave behind: nothing partial, nothing off loopback. */
async function noStrayState(app, fh, where) {
  const left = fs.existsSync(app.modelsDir) ? fs.readdirSync(app.modelsDir).filter((n) => /^\.archive-|\.part$|\.tmp$/i.test(n)) : [];
  assert.deepStrictEqual(left, [], `${where}: no temp folder or partial file left in the models root`);
  assert.deepStrictEqual(await app.violations(), [], `${where}: no request may leave loopback`);
  const off = fh.host.requests.filter((q) => !q.url.startsWith('http://127.0.0.1:'));
  assert.deepStrictEqual(off, [], `${where}: the fake host saw only loopback URLs`);
}

/** Click a row, wait for the outcome, return what happened. */
async function clickAndSettle(app, id) {
  const before = (await snapshot(app)).sel.active.modelId;
  const t0 = Date.now();
  assert.ok(await L.clickRow(app, id), `row ${id} exists`);
  await L.sleep(60);
  const s = await settle(app);
  const after = s.sel.active.modelId;
  const row = s.rows.find((r) => r.id === id);
  const job = s.sel.jobs?.[id];
  const outcome = after === id && before !== id ? 'became-active' : before === id ? 'already-active' : 'unchanged';
  return { id, before, after, outcome, ms: Date.now() - t0, status: row?.status ?? '', jobPhase: job?.phase ?? null, jobReason: job?.reason ?? null, snapshot: s };
}

function wordOverlap(text) {
  const got = new Set((String(text).toLowerCase().match(/[a-z']+/g) || []));
  return REF_WORDS.filter((w) => got.has(w)).length / REF_WORDS.length;
}

/** Push the sample through the real processAudio IPC (ffmpeg + sherpa for a CPU model). */
async function transcribeSample(app) {
  const b64 = fs.readFileSync(SAMPLE).toString('base64');
  return JSON.parse(await app.capture.eval(`(async () => { const b = Uint8Array.from(atob(${JSON.stringify(b64)}), (c) => c.charCodeAt(0));
    return JSON.stringify(await window.electronAPI.processAudio(b.buffer, {})); })()`));
}

/**
 * One launched app with a fake model host (+ optionally a saved remote server, which
 * the app takes as its starting selection) and the Linux CPU engine resources.
 */
function launchSuite(title, { remoteStart }, body) {
  describe(title, { skip: missing.length ? `prerequisites missing: ${missing.join(', ')}` : false, timeout: 600000 }, () => {
    const ctx = {};
    before(async () => {
      ctx.fh = await L.startFakeHost();
      ctx.remote = remoteStart ? await createFakeRemote({ models: ['srv-a'] }) : null;
      ctx.res = L.makeResources();
      if (!ctx.res) report.notes.push('no Linux sherpa-onnx / ffmpeg found: real CPU transcription skipped');
      ctx.app = await L.launchApp({
        modelBase: ctx.fh.base,
        binDir: ctx.res,
        gpu: true,
        electronArgs: SWIFTSHADER,
        preseed: ctx.remote ? ({ userData }) => fs.writeFileSync(path.join(userData, 'toolbar-endpoint-config.json'), JSON.stringify({ endpointUrl: ctx.remote.url, selectedModel: 'srv-a' })) : undefined,
      });
      await ctx.app.openPopup();
      await L.sleep(1200); // let the startup GPU probe and engine settle before timing
    });
    after(async () => {
      try { fs.writeFileSync(REPORT, JSON.stringify(report, null, 2)); } catch { /* best effort */ }
      if (ctx.app) await ctx.app.quit();
      if (ctx.remote) await ctx.remote.close();
      if (ctx.fh) await ctx.fh.close();
      if (ctx.res) fs.rmSync(ctx.res, { recursive: true, force: true });
    });
    body(ctx);
  });
}

launchSuite('app check (CPU start): real Electron app, real popup DOM', { remoteStart: false }, (ctx) => {
  test('the app boots with the real main process and the popup opens', async () => {
    const { app } = ctx;
    assert.match(app.log(), /Engine ready/);
    const wins = JSON.parse(await app.mainEval('JSON.stringify(globalThis.__appCheck.windows())'));
    assert.ok(wins.some((w) => w.url.endsWith('/popup.html')), 'popup window exists');
    assert.ok(wins.some((w) => w.url.endsWith('/index.html')), 'hidden capture window exists');
  });

  test('timings: IPC round trip, model:catalog, Settings open to full list, GPU probe per open', async () => {
    const { app } = ctx;
    const stat = (expr, n = 25) => app.popup.eval(`(async () => { const a = []; for (let i = 0; i < ${n}; i++) { const t = performance.now(); await ${expr}; a.push(performance.now() - t); } return a; })()`);
    const ipc = await stat('window.electronAPI.getAppVersion()');
    const cat = await stat('window.electron.model.catalog()');
    report.timings.ipcRoundTripMs = { median: median(ipc), max: Math.max(...ipc) };
    report.timings.catalogMs = { median: median(cat), max: Math.max(...cat) };

    const probes = () => app.log().split('\n').filter((l) => /GPU probe (result|failed)/.test(l)).length;
    const opens = [];
    const probeBefore = probes();
    for (let i = 0; i < 3; i++) {
      await app.popup.eval(`window.__t0 = performance.now(); window.__done = null; window.__mo?.disconnect();
        window.__mo = new MutationObserver(() => { if (!window.__done && document.querySelectorAll('[data-model-id]').length >= 12 && !/Loading models/.test(document.body.innerText)) window.__done = performance.now() - window.__t0; });
        window.__mo.observe(document.body, { subtree: true, childList: true, characterData: true }); 0`);
      await L.clickButton(app, 'Settings');
      await L.waitFor(() => app.popup.eval('window.__done'), { timeout: 20000, what: 'the full model list' });
      opens.push(await app.popup.eval('window.__done'));
      await L.sleep(400);
      if (i < 2) { await L.clickButton(app, 'Settings'); await L.sleep(300); }
    }
    report.timings.settingsOpenToFullListMs = opens;
    report.timings.gpuProbesPerSettingsOpen = (probes() - probeBefore) / 3;
    report.timings.gpuProbeIpcMs = await app.popup.eval(`(async () => { const t = performance.now(); await window.electron.ipcRenderer.invoke('webgpu:check-availability'); return performance.now() - t; })()`);
    assert.ok(median(opens) < 1500, `Settings open -> full list must be fast with a healthy server (median ${median(opens).toFixed(0)} ms)`);
    await shot(app, 'settings-cpu-start');
    await shot(app, 'settings-gpu-group', 'webgpu-whistle');
  });

  test('the list shows the 12 registry rows, the radio dot is the active model, one line per row', async () => {
    const { app } = ctx;
    const s = await settle(app);
    for (const id of ROWS) assert.ok(s.rows.some((r) => r.id === id), `row ${id} is listed`);
    assert.strictEqual(s.sel.active.modelId, 'local-fast');
    invariants(s, 'initial');
    for (const r of s.rows) assert.ok(r.name.length > 0 && r.name.length <= 28, `${r.id}: compact name "${r.name}"`);
    const buttons = await app.popup.eval(`[...document.querySelectorAll('[data-model-id]')].flatMap((r) => [...r.querySelectorAll('button')].map((b) => b.textContent.trim()))`);
    assert.ok(!buttons.some((t) => /Install|Verify/i.test(t)), 'no Install / Verify buttons in the list');
  });

  test('real CPU transcription through the real app (ffmpeg + sherpa-onnx + Parakeet 110m)', async (t) => {
    if (!ctx.res) return t.skip('no Linux sherpa-onnx / ffmpeg');
    const t0 = Date.now();
    const r = await transcribeSample(ctx.app);
    report.timings.cpuTranscribeMs = Date.now() - t0;
    assert.strictEqual(r.success, true, `transcribe failed: ${r.error}`);
    const overlap = wordOverlap(r.text);
    report.timings.cpuWordOverlap = overlap;
    assert.ok(overlap >= 0.8, `transcript matches the reference (word overlap ${(overlap * 100).toFixed(0)}%)`);
  });

  test('click each of the 12 rows: ready rows install and load, blocked rows fail with one line and change nothing', async () => {
    const { app, fh } = ctx;
    for (const id of ROWS) {
      const getsBefore = fh.host.requestsFor(id).filter((q) => q.method === 'GET').length;
      const r = await clickAndSettle(app, id);
      invariants(r.snapshot, `cpu-start click ${id}`);
      if (LOADS.includes(id)) {
        assert.strictEqual(r.outcome, 'became-active', `${id}: a ready CPU row installs, loads and becomes active (job ${r.jobPhase}: ${r.jobReason})`);
        assert.strictEqual(r.jobPhase, 'ready', `${id}: the load proof passed`);
      } else if (r.outcome === 'unchanged') {
        assert.strictEqual(r.after, 'local-fast', `${id}: a failed switch must leave the previous model active`);
        assert.ok(r.status.length > 0, `${id}: the row says why (one short line)`);
      }
      if (BLOCKED.includes(id)) {
        assert.strictEqual(r.outcome, 'unchanged', `${id}: a blocked row changes nothing`);
        assert.strictEqual(fh.host.requestsFor(id).filter((q) => q.method === 'GET').length, getsBefore, `${id}: a blocked row downloads nothing`);
      }
      report.matrix.push({ start: 'cpu', row: id, outcome: r.outcome, activeAfter: r.after, ms: r.ms, line: r.status, phase: r.jobPhase, reason: r.jobReason });
      if (id === 'webgpu-fluid-speech-pro') await shot(app, 'row-failed-gpu', id);
      if (id === 'local-fluid-speech-pro') await shot(app, 'row-failed-cpu', id);
      if (r.after !== 'local-fast') await clickAndSettle(app, 'local-fast');
    }
    const became = report.matrix.filter((m) => m.start === 'cpu' && m.row !== 'local-fast' && m.outcome === 'became-active').map((m) => m.row);
    assert.deepStrictEqual(became, LOADS, 'only the rows that can pass a real load proof here become active');
    await noStrayState(app, fh, 'after the cpu-start matrix');
  });

  test('an archive row installs from its (generated) archive over loopback: listed files only, nothing else left', async () => {
    const { app, fh } = ctx;
    assert.ok(ARCHIVE_ROWS.length > 0, 'the registry has at least one archive row');
    for (const id of ARCHIVE_ROWS) {
      const gets = fh.host.requestsFor(id).filter((q) => q.method === 'GET' && q.file === 'archive');
      assert.ok(gets.length > 0, `${id}: the archive was fetched from the fake host (loopback), not the network`);
      assert.ok(gets.every((q) => q.url.startsWith(`${fh.base}/archive/`)), `${id}: archive URL is the loopback one`);
      const row = REGISTRY.models.find((m) => m.id === id);
      const spec = Object.values(row.variants).find((v) => v.archive);
      const have = fs.readdirSync(path.join(app.modelsDir, 'cpu', row.storeKey)).sort();
      assert.deepStrictEqual(have, spec.files.map((f) => f.name).sort(), `${id}: exactly the listed files were extracted (the decoy member was not)`);
    }
  });

  test('a downloaded model is reused: clicking it again downloads nothing', async () => {
    const { app, fh } = ctx;
    assert.ok(fh.host.requestsFor('local-fluid-speech-pro').some((q) => q.method === 'GET'), 'the first click downloaded it');
    const before = fh.host.count();
    const r = await clickAndSettle(app, 'local-fluid-speech-pro');
    invariants(r.snapshot, 'second click');
    const gets = fh.host.requests.slice(before).filter((q) => q.method === 'GET').length;
    assert.strictEqual(gets, 0, `no GET on the second click, got ${gets}`);
  });

  test('a download shows pending in the row; a click on another row cancels the pending switch', async () => {
    const { app, fh } = ctx;
    const target = 'webgpu-phonon-2.5-en'; // a downloadable row; its files are held on the fake host
    fh.host.hold(target);
    await app.popup.eval(`window.electron.model.remove(${JSON.stringify(target)})`); // it was downloaded by the matrix run
    await L.sleep(300);
    await L.clickRow(app, target);
    await L.waitFor(async () => (await L.readRows(app)).find((r) => r.id === target)?.pending, { timeout: 10000, what: 'the row to show pending' });
    await shot(app, 'downloading', target);
    assert.strictEqual((await snapshot(app)).sel.active.modelId, 'local-fast', 'the current model keeps working meanwhile');
    await L.clickRow(app, 'local-fast');
    fh.host.release(target);
    const s = await settle(app);
    invariants(s, 'after cancel');
    assert.strictEqual(s.sel.active.modelId, 'local-fast', 'the manual click on another row cancelled the pending switch');
  });

  test('GPU start is NOT validated here (honest limit); the software adapter exists and rows fail cleanly', async () => {
    const { app } = ctx;
    const adapter = await app.capture.eval(`(async () => { const a = await navigator.gpu?.requestAdapter(); if (!a) return null; let dev = false; try { await a.requestDevice(); dev = true; } catch {} return { vendor: a.info?.vendor, arch: a.info?.architecture, f16: a.features.has('shader-f16'), device: dev }; })()`);
    report.gpu = { softwareAdapter: adapter, realModelLoaded: false, why: 'no real GPU model files here (the fake files are not ONNX) and SwiftShader has no shader-f16; GPU rows are validated only up to a clean load failure' };
    assert.ok(adapter && adapter.device, 'the hidden capture window can get a software WebGPU adapter + device');
    const gpuRows = report.matrix.filter((m) => m.row.startsWith('webgpu-') && m.start === 'cpu');
    assert.ok(gpuRows.length > 0);
  });

  test('the app log has no dictated text and no unhandled errors', async () => {
    const log = ctx.app.log();
    assert.ok(!/UNCAUGHT EXCEPTION|UNHANDLED REJECTION/.test(log), 'no uncaught exception / unhandled rejection in the app log');
    assert.ok(!/nightfall|squalid|brothels/i.test(log), 'no dictated text in the app log');
  });

  test('nothing left loopback: no non-loopback request was attempted by main, renderers or net.fetch', async () => {
    await noStrayState(ctx.app, ctx.fh, 'whole cpu-start run');
  });
});

launchSuite('app check (remote start): a saved server is the starting selection', { remoteStart: true }, (ctx) => {
  test('the radio dot is the saved server model, and every row click ends in a consistent state', async () => {
    const { app } = ctx;
    await L.clickButton(app, 'Settings');
    await L.waitFor(() => app.popup.eval(`document.querySelectorAll('[data-model-id]').length >= 13 && !/Loading models/.test(document.body.innerText)`), { timeout: 20000 });
    const s0 = await settle(app);
    assert.strictEqual(s0.sel.active.modelId, 'srv-a');
    invariants(s0, 'remote initial');
    await shot(app, 'remote-active', 'srv-a');
    for (const id of ROWS) {
      const getsBefore = ctx.fh.host.requestsFor(id).filter((q) => q.method === 'GET').length;
      const r = await clickAndSettle(app, id);
      invariants(r.snapshot, `remote-start click ${id}`);
      if (LOADS.includes(id)) {
        assert.strictEqual(r.outcome, 'became-active', `${id}: a ready CPU row installs, loads and becomes active (job ${r.jobPhase}: ${r.jobReason})`);
        assert.strictEqual(r.jobPhase, 'ready', `${id}: the load proof passed`);
      } else if (r.outcome === 'unchanged') assert.strictEqual(r.after, 'srv-a', `${id}: a failed switch returns to the remote server`);
      if (BLOCKED.includes(id)) {
        assert.strictEqual(r.outcome, 'unchanged', `${id}: a blocked row changes nothing`);
        assert.strictEqual(ctx.fh.host.requestsFor(id).filter((q) => q.method === 'GET').length, getsBefore, `${id}: a blocked row downloads nothing`);
      }
      report.matrix.push({ start: 'remote', row: id, outcome: r.outcome, activeAfter: r.after, ms: r.ms, line: r.status, phase: r.jobPhase, reason: r.jobReason });
      if (r.after !== 'srv-a') await clickAndSettle(app, 'srv-a');
    }
    await noStrayState(app, ctx.fh, 'after the remote-start matrix');
  });

  test('the user can always switch back to the bundled model', async () => {
    const back = await clickAndSettle(ctx.app, 'local-fast');
    assert.strictEqual(back.after, 'local-fast');
    invariants(back.snapshot, 'back to CPU');
    if (ctx.res) {
      const r = await transcribeSample(ctx.app);
      assert.strictEqual(r.success, true, `transcribe after switching back: ${r.error}`);
      assert.ok(wordOverlap(r.text) >= 0.8, 'the bundled CPU model transcribes after leaving the server');
    }
  });

  test('nothing left loopback during the remote-start run either', async () => {
    await noStrayState(ctx.app, ctx.fh, 'whole remote-start run');
  });
});

describe('app check: model list stays fast with an unresponsive configured server', { skip: missing.length ? 'prerequisites missing' : false, timeout: 120000 }, () => {
  test('Settings open -> full list when the saved server never answers', async () => {
    const net = await import('node:net');
    const hang = net.createServer((s) => { s.on('error', () => {}); });
    await new Promise((r) => hang.listen(0, '127.0.0.1', r));
    const fh = await L.startFakeHost();
    const app = await L.launchApp({
      modelBase: fh.base,
      preseed: ({ userData }) => fs.writeFileSync(path.join(userData, 'toolbar-endpoint-config.json'), JSON.stringify({ endpointUrl: `http://127.0.0.1:${hang.address().port}`, selectedModel: 'x' })),
    });
    try {
      await app.openPopup();
      await L.sleep(800);
      const t0 = Date.now();
      await L.clickButton(app, 'Settings');
      await shot(app, 'loading-models');
      await L.waitFor(() => app.popup.eval(`document.querySelectorAll('[data-model-id]').length >= 13 && !/Loading models/.test(document.body.innerText)`), { timeout: 5000, what: 'the full model list' });
      const ms = Date.now() - t0;
      report.timings.listWithUnresponsiveServerMs = ms;
      assert.ok(ms < 500, `the list took ${ms} ms to appear behind an unresponsive server`);
      assert.deepStrictEqual(await app.violations(), [], 'no request may leave loopback');
    } finally {
      try { fs.writeFileSync(REPORT, JSON.stringify(report, null, 2)); } catch { /* best effort */ }
      await app.quit(); await fh.close(); hang.close();
    }
  });
});

describe('app check: no usable GPU at all', { skip: missing.length ? 'prerequisites missing' : false, timeout: 120000 }, () => {
  test('a GPU row fails with one short line and the CPU model stays active', async () => {
    const fh = await L.startFakeHost();
    const app = await L.launchApp({ modelBase: fh.base }); // --disable-gpu: requestAdapter() is null
    try {
      await app.openPopup();
      await L.sleep(800);
      await L.clickButton(app, 'Settings');
      await L.waitFor(() => app.popup.eval(`document.querySelectorAll('[data-model-id]').length >= 13`), { timeout: 15000 });
      const r = await clickAndSettle(app, 'webgpu-parakeet-0.6b');
      invariants(r.snapshot, 'no-gpu click');
      assert.strictEqual(r.after, 'local-fast');
      assert.ok(r.status.length > 0, `the row says why: "${r.status}"`);
      report.gpu.noGpuLine = r.status;
      assert.deepStrictEqual(await app.violations(), [], 'no request may leave loopback');
      await shot(app, 'no-gpu', 'webgpu-parakeet-0.6b');
    } finally {
      try { fs.writeFileSync(REPORT, JSON.stringify(report, null, 2)); } catch { /* best effort */ }
      await app.quit(); await fh.close();
    }
  });
});

describe('app check: the network guard really blocks and records non-loopback requests', { skip: missing.length ? 'prerequisites missing' : false, timeout: 120000 }, () => {
  test('a fetch from main and from a renderer to a public host is refused and listed as a violation', async () => {
    const fh = await L.startFakeHost();
    const app = await L.launchApp({ modelBase: fh.base });
    try {
      await app.openPopup();
      const main = await app.mainEval(`fetch('https://example.invalid/x').then(() => 'reached', (e) => String(e.code))`);
      assert.strictEqual(main, 'APPCHECK_NO_NETWORK', 'main-process fetch is refused');
      const page = await app.popup.eval(`fetch('https://example.invalid/y').then(() => 'reached', () => 'refused')`);
      assert.strictEqual(page, 'refused', 'renderer fetch is refused');
      await L.sleep(200);
      const v = await app.violations();
      assert.ok(v.some((x) => x.via === 'fetch'), `main fetch recorded: ${JSON.stringify(v)}`);
      assert.ok(v.some((x) => x.via.startsWith('chromium:')), `renderer request recorded: ${JSON.stringify(v)}`);
    } finally {
      await app.quit(); await fh.close();
    }
  });
});
