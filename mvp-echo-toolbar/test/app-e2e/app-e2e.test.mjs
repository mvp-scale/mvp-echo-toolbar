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
const ROWS = REGISTRY.models.map((m) => m.id);
// Rows that ship a runtime but no way to get a working model here must fail with one line and change nothing.
const BLOCKED = REGISTRY.models.filter((m) => ['unavailable', 'retired'].includes(m.status)).map((m) => m.id);
// The picker (approved mock-up picker-v3) lists the same rows in Recorded and in Live, and
// tucks these under "N hidden" until the user shows them. Blocked rows are not listed at all.
const HIDDEN_DEFAULT = ['local-cohere-nano', 'local-fluid-speech-pro', 'local-parakeet-redux', 'local-whistle',
  'webgpu-cohere-nano', 'webgpu-phonon-2.5-en', 'webgpu-whistle-gpu'];
const SELECTABLE = ROWS.filter((id) => !BLOCKED.includes(id));
/** ONE selected model serves both modes: every selectable row is listed in both, and the switch moves no row. */
const listedIn = () => SELECTABLE;
/** Rows on a fresh card: the visible models and "Server URL…". */
const FRESH_ROWS = listedIn().filter((id) => !HIDDEN_DEFAULT.includes(id)).length + 1;
const sorted = (a) => [...a].sort();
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
  const mode = await app.popup.eval(`document.querySelector('button[data-mode][aria-pressed="true"]')?.dataset.mode ?? 'recorded'`);
  const sel = await app.popup.eval('window.electron.model.selection()');
  let saved = null;
  try { saved = JSON.parse(fs.readFileSync(path.join(app.userData, 'engine-state.json'), 'utf8')); } catch { /* not written yet */ }
  return { rows, mode, sel, saved };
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
  assert.strictEqual(checked[0].id, s.sel.active.modelId, `${where}: radio dot (${checked[0].id}) must equal the one selected model (${s.sel.active.modelId}), in either tab`);
  assert.ok(!('choices' in s.sel), `${where}: main holds no per-mode choices`);
  if (s.saved) {
    assert.strictEqual(s.saved.modelId, s.sel.active.modelId, `${where}: the saved model must equal the active model`);
    assert.deepStrictEqual(Object.keys(s.saved).filter((k) => /^(recorded|live)ModelId$/.test(k)), [], `${where}: the saved record names ONE model`);
  }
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
  const start = await snapshot(app);
  const before = start.sel.active.modelId;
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
        window.__mo = new MutationObserver(() => { if (!window.__done && document.querySelectorAll('[data-model-id]').length >= ${FRESH_ROWS} && !/Loading models/.test(document.body.innerText)) window.__done = performance.now() - window.__t0; });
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

  test('the fresh list: default rows visible, the rest under "N hidden", radio dot on the one selected model, one line per row', async () => {
    const { app } = ctx;
    const s = await settle(app);
    const ids = s.rows.map((r) => r.id);
    assert.deepStrictEqual(sorted(ids), sorted([...listedIn().filter((id) => !HIDDEN_DEFAULT.includes(id)), 'server-url']));
    assert.deepStrictEqual(sorted(await L.readHidden(app)), sorted(listedIn().filter((id) => HIDDEN_DEFAULT.includes(id))));
    assert.strictEqual(s.sel.active.modelId, 'local-fast');
    invariants(s, 'initial');
    for (const r of s.rows) assert.ok(r.name.length > 0 && r.name.length <= 28, `${r.id}: compact name "${r.name}"`);
    const buttons = await app.popup.eval(`[...document.querySelectorAll('[data-model-id], [data-hidden-id]')].flatMap((r) => [...r.querySelectorAll('button')].map((b) => (b.getAttribute('aria-label') || b.textContent).trim()))`);
    assert.ok(buttons.length > 0 && !buttons.some((t) => /Install|Verify/i.test(t)), 'no Install / Verify buttons in the list');
  });

  test('every hidden row can be shown again; blocked rows are not listed in either mode; the switch moves no row and no radio', async () => {
    const { app } = ctx;
    await L.showAllHidden(app);
    let order = null;
    for (const mode of ['live', 'recorded']) {
      assert.ok(await L.setMode(app, mode), `${mode} switch`);
      const rows = await L.readRows(app);
      const ids = rows.map((r) => r.id);
      assert.deepStrictEqual(sorted(ids), sorted([...listedIn(), 'server-url']), `${mode}: the listed rows`);
      assert.deepStrictEqual(await L.readHidden(app), [], `${mode}: nothing left hidden`);
      assert.deepStrictEqual(rows.filter((r) => r.checked).map((r) => r.id), ['local-fast'], `${mode}: the same radio`);
      if (order) assert.deepStrictEqual(ids, order, 'the switch reorders nothing');
      order = ids;
    }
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

  test('a native crash of the CPU engine process does not take the app down; dictation goes on and it restarts', async (t) => {
    if (!ctx.res) return t.skip('no Linux sherpa-onnx / ffmpeg');
    const { app } = ctx;
    const engines = async () => JSON.parse(await app.mainEval('JSON.stringify(globalThis.__appCheck.engineProcesses())'));
    const [pid, ...more] = await engines();
    assert.ok(pid && more.length === 0, 'one CPU engine utility process is resident');
    await app.mainEval('globalThis.__appCheck.crashEngineProcess()');
    await L.waitFor(async () => (await engines()).length === 0, { what: 'the engine process to be gone' });
    await L.waitFor(() => /PersistentHost: addon process exited/.test(app.log()), { what: 'the crash in the log' });
    assert.equal(app.exited(), null, 'the app is still running');
    const during = await transcribeSample(app);
    assert.strictEqual(during.success, true, `dictation right after the crash failed: ${during.error}`);
    assert.ok(wordOverlap(during.text) >= 0.8);
    await L.sleep(2500); // past the first restart backoff
    const after = await transcribeSample(app);
    assert.strictEqual(after.success, true, `dictation after the backoff failed: ${after.error}`);
    const next = await engines();
    assert.ok(next.length === 1 && next[0] !== pid, 'a new engine process serves the model');
  });

  test('click each listed row: ready rows install and load, others fail with one line and change nothing', async () => {
    const { app, fh } = ctx;
    for (const id of SELECTABLE) {
      const r = await clickAndSettle(app, id);
      invariants(r.snapshot, `cpu-start click ${id}`);
      if (LOADS.includes(id)) {
        assert.strictEqual(r.outcome, 'became-active', `${id}: a ready CPU row installs, loads and becomes active (job ${r.jobPhase}: ${r.jobReason})`);
        assert.strictEqual(r.jobPhase, 'ready', `${id}: the load proof passed`);
      } else if (r.outcome === 'unchanged') {
        assert.strictEqual(r.after, 'local-fast', `${id}: a failed switch must leave the previous model chosen`);
        assert.ok(r.status.length > 0, `${id}: the row says why (one short line)`);
      }
      report.matrix.push({ start: 'cpu', row: id, outcome: r.outcome, activeAfter: r.after, ms: r.ms, line: r.status, phase: r.jobPhase, reason: r.jobReason });
      if (id === 'webgpu-parakeet-0.6b') await shot(app, 'row-failed-gpu', id);
      if (id === 'local-fluid-speech-pro') await shot(app, 'row-failed-cpu', id);
      if (r.after !== 'local-fast') await clickAndSettle(app, 'local-fast');
    }
    const became = report.matrix.filter((m) => m.start === 'cpu' && m.row !== 'local-fast' && m.outcome === 'became-active').map((m) => m.row);
    assert.deepStrictEqual(became, LOADS, 'only the rows that can pass a real load proof here become active');
    await noStrayState(app, fh, 'after the cpu-start matrix');
  });

  test('blocked rows are refused by main too: one line, nothing downloaded, nothing changed', async () => {
    const { app, fh } = ctx;
    for (const id of BLOCKED) {
      const before = (await snapshot(app)).sel.active.modelId;
      const r = await app.popup.eval(`window.electron.model.select(${JSON.stringify(id)})`);
      assert.strictEqual(r.accepted, false, `${id}: a blocked row is refused`);
      assert.ok(r.reason && !r.reason.includes('\n'), `${id}: says why`);
      assert.strictEqual((await settle(app)).sel.active.modelId, before, `${id}: a blocked row changes nothing`);
      assert.strictEqual(fh.host.requestsFor(id).filter((q) => q.method === 'GET').length, 0, `${id}: a blocked row downloads nothing`);
    }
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
    await L.waitFor(() => app.popup.eval(`document.querySelectorAll('[data-model-id]').length >= ${FRESH_ROWS + 1} && !/Loading models/.test(document.body.innerText)`), { timeout: 20000 });
    await L.showAllHidden(app);
    const s0 = await settle(app);
    assert.strictEqual(s0.sel.active.modelId, 'srv-a');
    invariants(s0, 'remote initial');
    await shot(app, 'remote-active', 'srv-a');
    for (const id of SELECTABLE) {
      if ((await snapshot(app)).sel.active.modelId !== 'srv-a') await clickAndSettle(app, 'srv-a');
      const r = await clickAndSettle(app, id);
      invariants(r.snapshot, `remote-start click ${id}`);
      if (LOADS.includes(id)) {
        assert.strictEqual(r.outcome, 'became-active', `${id}: a ready CPU row installs, loads and becomes active (job ${r.jobPhase}: ${r.jobReason})`);
        assert.strictEqual(r.jobPhase, 'ready', `${id}: the load proof passed`);
      } else if (r.outcome === 'unchanged') assert.strictEqual(r.after, 'srv-a', `${id}: a failed switch returns to the remote server`);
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
      await L.waitFor(() => app.popup.eval(`document.querySelectorAll('[data-model-id]').length >= ${FRESH_ROWS} && !/Loading models/.test(document.body.innerText)`), { timeout: 5000, what: 'the full model list' });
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
      await L.waitFor(() => app.popup.eval(`document.querySelectorAll('[data-model-id]').length >= ${FRESH_ROWS}`), { timeout: 15000 });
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

// Chromium's fake microphone: the capture window's getUserMedia "hears" the sample, on a loop.
const FAKE_MIC = ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', `--use-file-for-fake-audio-capture=${SAMPLE}`];
/** Longer than the looped 6.6 s sample, so one whole pass is heard wherever the loop stood. */
const SPEAK_MS = 8500;

describe('app check: card views, ONE model for both modes across a restart, dictation from a fake microphone', { skip: missing.length ? `prerequisites missing: ${missing.join(', ')}` : false, timeout: 300000 }, () => {
  const ctx = {};
  const launch = async (reuseDir = null) => {
    // Typing into the focused window is Windows-only: here a Live session ends on the clipboard.
    const preseed = reuseDir ? undefined : ({ userData }) => fs.writeFileSync(path.join(userData, 'app-config.json'), JSON.stringify({ liveTypingEnabled: false }));
    ctx.app = await L.launchApp({ modelBase: ctx.fh.base, binDir: ctx.res, electronArgs: FAKE_MIC, reuseDir, preseed });
    await ctx.app.openPopup();
    await L.sleep(800);
    await ctx.app.popup.eval(`window.__errors = []; addEventListener('error', (e) => window.__errors.push(String(e.message))); addEventListener('unhandledrejection', (e) => window.__errors.push(String(e.reason))); 0`);
  };
  before(async () => {
    ctx.fh = await L.startFakeHost();
    ctx.res = L.makeResources();
    await launch();
  });
  after(async () => {
    if (ctx.app) await ctx.app.quit();
    if (ctx.fh) await ctx.fh.close();
    if (ctx.res) fs.rmSync(ctx.res, { recursive: true, force: true });
  });

  const inPopup = (expr) => ctx.app.popup.eval(expr);
  const has = (selector) => inPopup(`!!document.querySelector(${JSON.stringify(selector)})`);
  const popupHeightNow = async () => JSON.parse(await ctx.app.mainEval('JSON.stringify(globalThis.__appCheck.windows())')).find((w) => w.url.endsWith('/popup.html')).bounds.height;
  const appConfig = () => JSON.parse(fs.readFileSync(path.join(ctx.app.userData, 'app-config.json'), 'utf8'));
  const openSettings = async () => {
    if (!(await has('[role=radiogroup]'))) await L.clickButton(ctx.app, 'Settings');
    await L.waitFor(() => inPopup(`document.querySelectorAll('[data-model-id]').length > 1 && !/Loading models/.test(document.body.innerText)`), { what: 'the model list' });
  };
  const checkedRow = async () => (await L.readRows(ctx.app)).find((r) => r.checked)?.id;

  test('Settings, Help and Debug open (the popup grows) and close', async () => {
    const { app } = ctx;
    const small = await popupHeightNow();
    await openSettings();
    await L.waitFor(async () => (await popupHeightNow()) > small, { timeout: 5000, what: 'the popup to grow for Settings' });
    assert.ok(await L.clickButton(app, '?'), 'the Help button');
    await L.waitFor(() => has('[data-testid="help-view"]'), { what: 'Help' });
    assert.ok(await inPopup(`document.querySelectorAll('[data-shortcut]').length >= 2`), 'Help lists the shortcuts');
    await L.clickButton(app, '?');
    await L.waitFor(() => has('[role=radiogroup]'), { what: 'Help to go back to Settings' });
    await L.clickButton(app, 'Debug');
    await L.waitFor(() => has('[data-testid="debug-view"]'), { what: 'Debug' });
    await L.clickButton(app, 'Debug');
    await L.waitFor(async () => !(await has('[data-testid="debug-view"]')), { what: 'Debug to close' });
    await L.waitFor(async () => (await popupHeightNow()) === small, { timeout: 5000, what: 'the popup to shrink back' });
    assert.deepStrictEqual(await inPopup('window.__errors'), [], 'no error in the popup');
  });

  /** Log lines that mean a model is being (re)selected, loaded or swapped. */
  const MODEL_WORK = /ModelSelect:|EngineManager: (selected|loading)|webgpu:load|Received webgpu:load|swapped in/;
  /** Log lines of a press that was refused. */
  const REFUSED = /not recording|Switching GPU model|GPU model is still loading/i;

  test('ONE model: choosing it, hiding and showing rows; the Recorded|Live switch moves no radio, reloads no model and refuses no press', async () => {
    const { app } = ctx;
    await openSettings();
    // Show a row that is hidden by default, choose it.
    await L.readHidden(app);
    await inPopup(`document.querySelector('[data-hidden-id="local-whistle"] button[aria-label="Show"]').click()`);
    await L.waitFor(() => has('[data-model-id="local-whistle"]'), { what: 'the shown row' });
    const picked = await clickAndSettle(app, 'local-whistle');
    assert.strictEqual(picked.outcome, 'became-active', `whistle loads (${picked.jobReason})`);
    assert.strictEqual(await checkedRow(), 'local-whistle');
    const saved = () => JSON.parse(fs.readFileSync(path.join(app.userData, 'engine-state.json'), 'utf8'));
    assert.strictEqual(saved().modelId, 'local-whistle');
    assert.deepStrictEqual(Object.keys(saved()).filter((k) => /^(recorded|live)ModelId$/.test(k)), [], 'the record names one model');

    // Flip the switch back and forth: nothing is selected, loaded, swapped or refused.
    const mark = app.log().length;
    const rev = (await inPopup('window.electron.model.selection()')).rev;
    for (const mode of ['live', 'recorded', 'live', 'recorded']) {
      assert.ok(await L.setMode(app, mode), `${mode} switch`);
      assert.strictEqual(await checkedRow(), 'local-whistle', `the same radio in ${mode}`);
      assert.match(await inPopup(`document.querySelector('.foot .l').textContent`), /^Ready · Whistle · CPU$/, `the footer in ${mode}`);
    }
    assert.deepStrictEqual(app.log().slice(mark).split('\n').filter((l) => MODEL_WORK.test(l) || REFUSED.test(l)), [], 'the switch caused no model work and no refusal');
    assert.strictEqual((await inPopup('window.electron.model.selection()')).rev, rev, 'main did not even push a new selection');

    // The model in use cannot be hidden; another visible one can.
    assert.strictEqual(await inPopup(`document.querySelector('[data-model-id="local-whistle"] button[aria-label="Hide this model"]').disabled`), true);
    await inPopup(`document.querySelector('[data-model-id="local-parakeet-v2"] button[aria-label="Hide this model"]').click()`);
    await L.waitFor(() => appConfig().hiddenModels?.includes('local-parakeet-v2'), { what: 'the hidden list to be saved' });
    assert.ok(!appConfig().hiddenModels.includes('local-whistle'), 'the shown row left the saved hidden list');
    assert.ok(!(await has('[data-model-id="local-parakeet-v2"]')));
    assert.ok((await L.readHidden(app)).includes('local-parakeet-v2'));
  });

  test('the one model and the hidden list survive a restart', async () => {
    await ctx.app.quit({ keep: true });
    await launch(ctx.app.dir);
    await openSettings();
    const sel = await inPopup('window.electron.model.selection()');
    assert.strictEqual(sel.active.modelId, 'local-whistle');
    assert.ok(!('choices' in sel));
    assert.strictEqual(await checkedRow(), 'local-whistle');
    assert.ok(await has('[data-model-id="local-whistle"]'), 'the shown row is still shown');
    assert.ok(!(await has('[data-model-id="local-parakeet-v2"]')), 'the hidden row is still hidden');
    await L.setMode(ctx.app, 'live');
    assert.strictEqual(await checkedRow(), 'local-whistle', 'the same model in Live after a restart');
    await L.setMode(ctx.app, 'recorded');
  });

  test('a record from the two-model version is folded into ONE at startup, once, with one log line', async () => {
    const { app } = ctx;
    await app.quit({ keep: true });
    const file = path.join(app.userData, 'engine-state.json');
    // Recorded was Whistle, Live was the bundled model, and the bundled model was the resident one: Recorded wins.
    fs.writeFileSync(file, JSON.stringify({ rev: 9, engine: 'local', modelId: 'local-fast', recordedModelId: 'local-whistle', liveModelId: 'local-fast', status: 'unknown' }));
    await launch(app.dir);
    await openSettings();
    const said = ctx.app.log().split('\n').filter((l) => /saved Recorded .* and Live .* differed/.test(l));
    assert.strictEqual(said.length, 1, said.join('\n'));
    assert.match(said[0], /kept the Recorded one, local-whistle, for both/);
    assert.strictEqual(await checkedRow(), 'local-whistle');
    assert.strictEqual((await inPopup('window.electron.model.selection()')).active.modelId, 'local-whistle');
    const record = JSON.parse(fs.readFileSync(path.join(ctx.app.userData, 'engine-state.json'), 'utf8'));
    assert.strictEqual(record.modelId, 'local-whistle');
    assert.deepStrictEqual(Object.keys(record).filter((k) => /^(recorded|live)ModelId$/.test(k)), [], 'the saved record names one model');
    // Second start: nothing left to fold.
    await ctx.app.quit({ keep: true });
    await launch(ctx.app.dir);
    assert.deepStrictEqual(ctx.app.log().split('\n').filter((l) => /differed/.test(l)), [], 'migrated once');
  });

  test('CPU recorded dictation: hotkey, fake microphone, raw PCM to sherpa-onnx, clipboard', async (t) => {
    if (!ctx.res) return t.skip('no Linux sherpa-onnx / ffmpeg');
    const { app } = ctx;
    await openSettings();
    const back = await clickAndSettle(app, 'local-fast'); // Whistle here is a fake runner: dictate on the real engine
    assert.strictEqual(back.after, 'local-fast');
    const mark = app.log().length;
    assert.ok(await app.mainEval(`globalThis.__appCheck.press('Z')`), 'the dictation hotkey is registered');
    await L.sleep(SPEAK_MS);
    await app.mainEval(`globalThis.__appCheck.press('Z')`);
    // "✓ N chars · rec …" is written only for a raw-PCM recording (the webm path says nothing).
    const line = await L.waitFor(() => app.log().slice(mark).match(/✓ \d+ chars · rec [\d.]+s .*copied/)?.[0], { timeout: 60000, what: 'the dictation to finish' });
    report.timings.dictationLine = line;
    assert.ok(!REFUSED.test(app.log().slice(mark)), 'the press was not refused');
    const last = await inPopup('window.electronAPI.getLastTranscription()');
    assert.ok(wordOverlap(last.text) >= 0.8, `the dictated text matches the sample (${(wordOverlap(last.text) * 100).toFixed(0)}%)`);
    assert.strictEqual(await app.mainEval('globalThis.__appCheck.clipboard()'), last.text, 'the text is on the clipboard');
  });

  test('CPU live session from the same microphone: Silero VAD loads and runs under onnxruntime-web', async (t) => {
    if (!ctx.res) return t.skip('no Linux sherpa-onnx / ffmpeg');
    const { app } = ctx;
    await app.capture.eval(`window.__fetched = []; { const f = window.fetch.bind(window); window.fetch = async (u, ...a) => { const r = await f(u, ...a); window.__fetched.push({ url: String(u), ok: r.ok }); return r; }; } 0`);
    const mark = app.log().length;
    assert.ok(await app.mainEval(`globalThis.__appCheck.press('X')`), 'the live hotkey is registered');
    await L.sleep(SPEAK_MS);
    await app.mainEval(`globalThis.__appCheck.press('X')`);
    const done = await L.waitFor(() => app.log().slice(mark).match(/live: (\d+) chars · (\d+) chunks · (\d+) failed · copied/), { timeout: 60000, what: 'the live session to finish' });
    report.timings.liveLine = done[0];
    assert.ok(Number(done[1]) > 0, 'the live session produced text');
    assert.ok(!REFUSED.test(app.log().slice(mark)), 'the live press was not refused, straight after a dictation on the same model');
    assert.ok(!MODEL_WORK.test(app.log().slice(mark)), 'a dictation then a live session on one model reloaded nothing');
    assert.strictEqual(done[3], '0', 'no live chunk failed');
    assert.ok(!/Silero VAD unavailable/.test(app.log().slice(mark)), `Silero fell back to the energy gate: ${app.log().slice(mark).match(/.*Silero.*/)?.[0]}`);
    const fetched = await app.capture.eval('window.__fetched');
    assert.ok(fetched.some((f) => /silero_vad[^/]*\.onnx$/.test(f.url) && f.ok), `the VAD model was read from the build: ${JSON.stringify(fetched)}`);
    // The session swallows a failing VAD run (it counts as speech), so run the built model once here too.
    const assets = fs.readdirSync(path.join(L.ROOT, 'dist/renderer/assets'));
    const ortFile = assets.find((f) => /^ort\..*\.js$/.test(f));
    const onnx = assets.find((f) => /^silero_vad.*\.onnx$/.test(f));
    const vad = await app.capture.eval(`(async () => {
      const m = await import(new URL('./assets/${ortFile}', location.href).href);
      const ort = [m, m.default, ...Object.values(m)].find((x) => x?.InferenceSession);
      const session = await ort.InferenceSession.create(new Uint8Array(await (await fetch('./assets/${onnx}')).arrayBuffer()), { executionProviders: ['wasm'] });
      const wav = Uint8Array.from(atob(${JSON.stringify(fs.readFileSync(SAMPLE).toString('base64'))}), (c) => c.charCodeAt(0));
      const view = new DataView(wav.buffer);
      let state = new Float32Array(256); let context = new Float32Array(64); let speech = 0; let frames = 0;
      for (let at = 44; at + 1024 <= wav.length; at += 1024) {
        const input = new Float32Array(576); input.set(context);
        for (let i = 0; i < 512; i++) input[64 + i] = view.getInt16(at + i * 2, true) / 32768;
        const out = await session.run({ input: new ort.Tensor('float32', input, [1, 576]), state: new ort.Tensor('float32', state, [2, 1, 128]), sr: new ort.Tensor('int64', BigInt64Array.from([16000n]), []) });
        state = Float32Array.from(out.stateN.data); context = input.slice(512);
        frames++; if (out.output.data[0] >= 0.5) speech++;
      }
      return { speech, frames };
    })()`);
    report.timings.sileroSpeechFrames = vad;
    assert.ok(vad.speech > vad.frames * 0.3, `Silero hears the speech in the sample: ${JSON.stringify(vad)}`);
  });

  test('closing the popup and opening it again keeps the card usable', async () => {
    const { app } = ctx;
    const visible = async () => JSON.parse(await app.mainEval('JSON.stringify(globalThis.__appCheck.windows())')).find((w) => w.url.endsWith('/popup.html')).visible;
    await inPopup(`document.querySelector('button[aria-label="Close"]').click()`);
    await L.waitFor(async () => !(await visible()), { what: 'the popup to hide' });
    await app.mainEval('globalThis.__appCheck.trayClick()');
    await L.waitFor(visible, { what: 'the popup to show again' });
    await openSettings();
    assert.ok(!(await has('[data-model-id="local-parakeet-v2"]')));
    assert.deepStrictEqual(await app.violations(), [], 'no request may leave loopback');
    assert.ok(!/UNCAUGHT EXCEPTION|UNHANDLED REJECTION/.test(app.log()));
    assert.ok(!/nightfall|squalid|brothels/i.test(app.log()), 'no dictated text in the app log');
  });
});
