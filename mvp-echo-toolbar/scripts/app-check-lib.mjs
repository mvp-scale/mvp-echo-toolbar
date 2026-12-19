/**
 * Local app check, chain layer 3: launch the REAL Electron app (real main process,
 * real preload, real renderer windows built into dist/) on this headless box and
 * drive its real DOM over raw CDP. No Playwright, no `ws`: Node's built-in WebSocket.
 *
 * How it runs without a display: see scripts/app-check-main.js (offscreen windows
 * under `--ozone-platform=headless`, a do-nothing tray, an isolated userData and
 * models dir, a scaled registry served by an in-process HTTP fake model host).
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
export const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const ELECTRON = path.join(ROOT, 'node_modules/electron/dist/electron');
const MAIN = path.join(ROOT, 'scripts/app-check-main.js');
/** Linux stand-in for the bundled Windows Cactus runner (the real cactus.exe cannot run natively here). */
export const FAKE_CACTUS = path.join(ROOT, 'testkit/fake-cactus.sh');
/** Chromium switch: every host except loopback fails DNS, so no renderer or net.fetch call can leave the box. */
const NO_NETWORK = '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1';
/** fake-host base URL -> the scaled registry document file the app process loads. */
const registryFiles = new Map();

/** Is the headless launch possible at all (electron binary + built renderer)? */
export function prerequisites() {
  const missing = [];
  if (process.platform !== 'linux') missing.push('linux only');
  if (!fs.existsSync(ELECTRON)) missing.push('node_modules/electron/dist/electron');
  if (!fs.existsSync(path.join(ROOT, 'dist/renderer/popup.html'))) missing.push('dist/renderer (run `npx vite build`)');
  return missing;
}

// ───────────────────────── raw CDP ─────────────────────────

/** A connected CDP target: `send(method, params)`, `eval(expr)`, `close()`. */
export async function connect(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = (e) => reject(new Error(`CDP connect failed: ${wsUrl}`)); });
  let id = 0;
  const pending = new Map();
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    const p = m.id && pending.get(m.id);
    if (p) { pending.delete(m.id); m.error ? p.reject(new Error(`${p.method}: ${m.error.message}`)) : p.resolve(m.result); }
  };
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const i = ++id;
    pending.set(i, { resolve, reject, method });
    ws.send(JSON.stringify({ id: i, method, params }));
  });
  return {
    send,
    /** Evaluate in the page (awaits promises) and return the JSON value. */
    async eval(expression) {
      const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) throw new Error(`eval: ${r.exceptionDetails.exception?.description || r.exceptionDetails.text}`);
      return r.result.value;
    },
    close: () => { try { ws.close(); } catch { /* gone */ } },
  };
}

const getJson = async (url) => (await fetch(url)).json();

async function waitFor(fn, { timeout = 15000, every = 100, what = 'condition' } = {}) {
  const end = Date.now() + timeout;
  let last;
  for (;;) {
    try { last = await fn(); if (last) return last; } catch (e) { last = e; }
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}${last instanceof Error ? `: ${last.message}` : ''}`);
    await sleep(every);
  }
}

// ───────────────────────── fake model host over HTTP ─────────────────────────

/**
 * The fake model host (testkit/fake-model-host.js) behind a real loopback HTTP
 * server, so the real app's `net.fetch` downloads real (scaled-down) bytes. Sets
 * MVP_MODEL_BASE in THIS process too: the store builds its URLs from it.
 *
 * A model published as one archive (registry `archive` descriptor) is served as a tiny
 * generated tar.bz2 (testkit/fake-archive.js) at `<base>/archive/<file name>`; the scaled
 * registry the app loads carries that archive's real size and sha256, and the app's fetch
 * seam (scripts/app-check-main.js) routes the row's official https URL there.
 */
export async function startFakeHost() {
  const server = http.createServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}/models`;
  process.env.MVP_MODEL_BASE = base;
  const { createRegistry } = require(path.join(ROOT, 'app/stt/model-registry.js'));
  const { scaleDoc, createFakeModelHost } = require(path.join(ROOT, 'testkit/fake-model-host.js'));
  const store = require(path.join(ROOT, 'app/main/model-store.js'));
  const { scaleArchives } = require(path.join(ROOT, 'testkit/fake-archive.js'));
  const doc = scaleDoc(require(path.join(ROOT, 'app/stt/model-registry.json')));
  const { blobs } = scaleArchives(doc);
  const registry = createRegistry(doc);
  const host = createFakeModelHost({ registry, store });
  for (const [name, b] of blobs) {
    host.index.set(`${base}/archive/${name}`, { rowId: b.rowId, rowIds: new Set([b.rowId]), variant: b.variant, file: 'archive', content: b.content });
  }
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mvp-app-check-reg-'));
  const registryFile = path.join(workDir, 'model-registry.scaled.json');
  fs.writeFileSync(registryFile, JSON.stringify(doc));
  registryFiles.set(base, registryFile);
  server.on('request', async (req, res) => {
    try {
      const r = await host.fetch(`http://127.0.0.1:${port}${req.url}`, { method: req.method, headers: req.headers.range ? { Range: req.headers.range } : {} });
      res.writeHead(r.status, Object.fromEntries(r.headers));
      res.end(Buffer.from(await r.arrayBuffer()));
    } catch (e) { res.statusCode = 500; res.end(String(e && e.message)); }
  });
  return {
    host, registry, base, port, registryFile,
    close: () => new Promise((r) => { server.closeAllConnections?.(); registryFiles.delete(base); fs.rmSync(workDir, { recursive: true, force: true }); server.close(r); }),
  };
}

// ───────────────────────── launching the app ─────────────────────────

let nextPort = 9400 + (process.pid % 300) * 4;

/**
 * Launch the real app. Returns handles to the main process (node inspector), the
 * popup (opened by clicking the tray) and the hidden capture window.
 *
 * @param {object} o
 * @param {string} [o.modelBase]    MVP_MODEL_BASE (fake host); omitted = real network (never do that in a test)
 * @param {string[]} [o.electronArgs] extra Chromium switches, e.g. the WebGPU probes
 * @param {object} [o.env]
 * @param {string|null} [o.binDir]  directory to use as `process.resourcesPath` (holds sherpa-onnx-bin/)
 */
export async function launchApp({ modelBase, electronArgs = [], env = {}, binDir = null, preseed, gpu = false, appArgs = [], reuseDir = null } = {}) {
  // `reuseDir` (a previous app's `.dir`, quit with `keep`) is a restart: same settings, same models.
  const dir = reuseDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'mvp-app-check-'));
  const userData = path.join(dir, 'userData');
  const localAppData = path.join(dir, 'LocalAppData');
  const tmp = path.join(dir, 'tmp');
  for (const d of [userData, localAppData, tmp]) fs.mkdirSync(d, { recursive: true });
  const version = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
  fs.writeFileSync(path.join(userData, 'welcome-config.json'), JSON.stringify({ dismissedVersion: version }));
  if (preseed) preseed({ userData, localAppData, tmp });
  // The checks read the log file, which the app writes only with `logging: true`.
  const appConfig = path.join(userData, 'app-config.json');
  const seeded = fs.existsSync(appConfig) ? JSON.parse(fs.readFileSync(appConfig, 'utf8')) : {};
  fs.writeFileSync(appConfig, JSON.stringify({ ...seeded, logging: true }));
  const cdp = nextPort++;
  const inspect = nextPort++;
  const proc = spawn(ELECTRON, [
    // The headless display is 1x1 unless told otherwise, and the popup is capped to the work area.
    '--ozone-platform=headless', '--ozone-override-screen-size=1920,1080', '--no-sandbox', ...(gpu ? [] : ['--disable-gpu']), '--disable-dev-shm-usage',
    `--remote-debugging-port=${cdp}`, `--inspect=${inspect}`, NO_NETWORK, ...electronArgs, MAIN, ...appArgs,
  ], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env, MVP_APPCHECK_OSR: '1', MVP_APPCHECK_USERDATA: userData, LOCALAPPDATA: localAppData, TMPDIR: tmp,
      MVP_CACTUS_BIN: FAKE_CACTUS,
      ...(modelBase ? { MVP_MODEL_BASE: modelBase, MVP_APPCHECK_SCALED: '1', ...(registryFiles.has(modelBase) ? { MVP_APPCHECK_REGISTRY: registryFiles.get(modelBase) } : {}) } : {}),
      ...(binDir ? { MVP_APPCHECK_RESOURCES: binDir } : {}),
      ...env,
    },
  });
  let stdout = '';
  proc.stdout.on('data', (d) => { stdout += d; });
  proc.stderr.on('data', (d) => { stdout += d; });
  let exited = null;
  proc.on('exit', (code, sig) => { exited = { code, sig }; });

  const logFile = path.join(tmp, 'mvp-echo-toolbar-debug.log');
  const app = {
    dir, userData, localAppData, tmp, proc, cdpPort: cdp, logFile,
    exited: () => exited,
    /** Non-loopback requests the app tried (net.fetch, fetch, node http(s), any Chromium session): must be []. */
    violations: async () => JSON.parse(await app.mainEval('JSON.stringify(globalThis.__appCheck.violations())')),
    stdout: () => stdout,
    log: () => { try { return fs.readFileSync(logFile, 'utf8'); } catch { return ''; } },
    modelsDir: path.join(localAppData, 'mvp-echo-toolbar', 'models'),
    main: null,
    popup: null,
    capture: null,
    /** Evaluate in the MAIN process (node inspector) against the wrapper's hooks. */
    async mainEval(expr) {
      const r = await app.main.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) throw new Error(`main eval: ${r.exceptionDetails.exception?.description || r.exceptionDetails.text}`);
      return r.result.value;
    },
    async target(urlPart) {
      const list = await getJson(`http://127.0.0.1:${cdp}/json`);
      const t = list.find((x) => x.type === 'page' && x.url.includes(urlPart));
      return t ? connect(t.webSocketDebuggerUrl) : null;
    },
    /** Click the tray (opens the popup the way a user does) and attach to it. */
    async openPopup() {
      await app.mainEval('globalThis.__appCheck.trayClick()');
      app.popup = await waitFor(() => app.target('popup.html'), { what: 'popup target' });
      await waitFor(() => app.popup.eval("document.readyState === 'complete' && !!document.querySelector('button')"), { what: 'popup DOM' });
      return app.popup;
    },
    /** Screenshot of the popup page at 380x300, 2x, as PNG bytes. */
    async screenshot(file) {
      const r = await app.popup.send('Page.captureScreenshot', { format: 'png', clip: { x: 0, y: 0, width: 380, height: 300, scale: 2 } });
      const buf = Buffer.from(r.data, 'base64');
      if (file) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, buf); }
      return buf;
    },
    dir,
    async quit({ keep = false } = {}) {
      for (const c of [app.popup, app.capture, app.main]) c?.close();
      if (!exited) { proc.kill('SIGTERM'); await Promise.race([new Promise((r) => proc.once('exit', r)), sleep(4000)]); }
      if (!exited) proc.kill('SIGKILL');
      if (!keep) fs.rmSync(dir, { recursive: true, force: true });
    },
  };

  try {
    const list = await waitFor(async () => {
      if (exited) throw new Error(`app exited early (${JSON.stringify(exited)}):\n${stdout.slice(-1500)}`);
      return getJson(`http://127.0.0.1:${inspect}/json`);
    }, { what: 'node inspector', timeout: 30000 });
    app.main = await connect(list[0].webSocketDebuggerUrl);
    await waitFor(() => app.mainEval('!!globalThis.__appCheck'), { what: 'wrapper hooks' });
    app.capture = await waitFor(() => app.target('index.html'), { what: 'capture window', timeout: 30000 });
    await waitFor(() => /Engine ready/.test(app.log()), { what: 'Engine ready in the log', timeout: 30000 });
  } catch (e) {
    await app.quit();
    throw e;
  }
  return app;
}

/**
 * A fake `process.resourcesPath` holding sherpa-onnx-bin/ with the LINUX sherpa-onnx-offline
 * (symlinked: its rpath resolves from the real file) and ffmpeg as `ffmpeg.exe` (the name
 * the app looks for). Returns null when no Linux sherpa is available (set MVP_SHERPA_LINUX_DIR
 * to the extracted release directory; default: the probe copy in /tmp).
 */
export function makeResources() {
  const guess = fs.existsSync('/tmp/probe-sherpa') ? fs.readdirSync('/tmp/probe-sherpa').map((d) => path.join('/tmp/probe-sherpa', d)).find((d) => fs.existsSync(path.join(d, 'bin/sherpa-onnx-offline'))) : null;
  const dir = process.env.MVP_SHERPA_LINUX_DIR || guess;
  const ffmpeg = ['/usr/bin/ffmpeg', '/usr/local/bin/ffmpeg'].find((p) => fs.existsSync(p));
  if (!dir || !fs.existsSync(path.join(dir, 'bin/sherpa-onnx-offline')) || !ffmpeg) return null;
  const res = fs.mkdtempSync(path.join(os.tmpdir(), 'mvp-app-check-res-'));
  const bin = path.join(res, 'sherpa-onnx-bin');
  fs.mkdirSync(bin);
  fs.symlinkSync(path.join(dir, 'bin/sherpa-onnx-offline'), path.join(bin, 'sherpa-onnx-offline'));
  fs.symlinkSync(ffmpeg, path.join(bin, 'ffmpeg.exe'));
  return res;
}

// ───────────────────────── DOM helpers for the picker ─────────────────────────

/** Click a button by its visible text in the popup. */
export const clickButton = (app, text) => app.popup.eval(`(() => {
  const b = [...document.querySelectorAll('button')].find((x) => x.textContent.trim() === ${JSON.stringify(text)});
  if (!b) return false; b.click(); return true; })()`);

/** The picker rows as the user sees them: id, checked, label, status text, bar. */
export const readRows = (app) => app.popup.eval(`[...document.querySelectorAll('[data-model-id]')].map((r) => ({
  id: r.dataset.modelId, checked: r.getAttribute('aria-checked') === 'true', pending: r.dataset.pending === 'true',
  name: (r.querySelector('.nm .t') ?? r.querySelector('.nm'))?.textContent?.trim() ?? '', status: r.querySelector('[data-status]')?.textContent?.trim() ?? '',
  bar: r.querySelector('[role=progressbar]')?.getAttribute('aria-valuenow') ?? null }))`);

export const clickRow = (app, id) => app.popup.eval(`(() => { const r = document.querySelector('[data-model-id=${JSON.stringify(id)}]'); if (!r) return false; r.click(); return true; })()`);

/** Flip the card's Recorded | Live switch and wait for the rows to follow. */
export const setMode = (app, mode) => app.popup.eval(`(async () => {
  const b = document.querySelector('button[data-mode=${JSON.stringify(mode)}]');
  if (!b) return false; b.click(); await new Promise((r) => setTimeout(r, 80));
  return b.getAttribute('aria-pressed') === 'true'; })()`);

/** Ids tucked under "N hidden" (opens every such bar first). */
export const readHidden = (app) => app.popup.eval(`(async () => {
  // One at a time, with a render between: two clicks in one tick is not something a user can do.
  for (const bar of document.querySelectorAll('[data-hidden-bar][aria-expanded="false"]')) {
    bar.click(); await new Promise((r) => setTimeout(r, 80));
  }
  return [...document.querySelectorAll('[data-hidden-id]')].map((r) => r.dataset.hiddenId); })()`);

/** Press the eye on every hidden row, the way a user brings them back. */
export async function showAllHidden(app) {
  for (const id of await readHidden(app)) {
    await app.popup.eval(`document.querySelector('[data-hidden-id=${JSON.stringify(id)}] button[aria-label="Show"]').click()`);
    await sleep(80);
  }
}

export { waitFor };
