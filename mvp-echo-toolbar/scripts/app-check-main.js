/**
 * Electron entry for the LOCAL app check (chain layer 3). NOT shipped, NOT used by
 * the app. It starts the REAL main process (app/main/main-simple.js) after three
 * test-only adaptations, all made from OUTSIDE app/ so the app has no test seam:
 *
 *  1. userData is an isolated directory (MVP_APPCHECK_USERDATA), set before ready.
 *  2. Registry: when MVP_APPCHECK_SCALED=1 the cached `model-registry.json` is replaced
 *     by the scaled document (every file <= 64 KiB, hashes recomputed) that
 *     testkit/fake-model-host.js serves over HTTP, so downloads are real but tiny.
 *  3. Headless: Electron 43's `--ozone-platform=headless` segfaults when a normal
 *     BrowserWindow is created (measured), but works for offscreen-rendered windows.
 *     With MVP_APPCHECK_OSR=1 every BrowserWindow is created with
 *     webPreferences.offscreen = true (only the paint path differs).
 *  4. Network guard: every http(s)/ws request that does not go to loopback is recorded
 *     (`__appCheck.violations()`) and refused, in net.fetch, global fetch, node http(s) and
 *     every Chromium session. The one exception is an ARCHIVE URL of the registry (a model
 *     published as one tar.bz2): that exact URL is answered by the fake host over loopback
 *     (`<MVP_MODEL_BASE>/archive/<file name>`), not refused.
 *  Optionally MVP_APPCHECK_RESOURCES points process.resourcesPath at a directory
 *  holding sherpa-onnx-bin/ (the Linux CPU binary) so the real CPU engine resolves.
 */
const path = require('path');
const Module = require('module');
const E = process.env;

const { app } = require('electron');
try { app.setVersion(require(path.join(__dirname, '..', 'package.json')).version); } catch (_e) { /* keep Electron's */ }
if (E.MVP_APPCHECK_USERDATA) app.setPath('userData', E.MVP_APPCHECK_USERDATA);
if (E.MVP_APPCHECK_RESOURCES) {
  Object.defineProperty(process, 'resourcesPath', { value: E.MVP_APPCHECK_RESOURCES, configurable: true, writable: true });
}

const root = path.join(__dirname, '..');
const archiveRoutes = new Map(); // real archive URL -> loopback URL on the fake host
if (E.MVP_APPCHECK_SCALED === '1') {
  const file = path.join(root, 'app/stt/model-registry.json');
  // The test process writes the scaled document (archive descriptors included) and hands it over.
  const original = require(file); // puts the module in the require cache so its exports can be replaced
  let doc;
  if (E.MVP_APPCHECK_REGISTRY) doc = JSON.parse(require('fs').readFileSync(E.MVP_APPCHECK_REGISTRY, 'utf8'));
  else doc = require(path.join(root, 'testkit/fake-model-host.js')).scaleDoc(original);
  const { archiveUrls, archiveName } = require(path.join(root, 'testkit/fake-archive.js'));
  for (const u of archiveUrls(doc)) archiveRoutes.set(u, `${E.MVP_MODEL_BASE}/archive/${archiveName(u)}`);
  require.cache[require.resolve(file)].exports = doc;
}

// ── network guard: nothing leaves loopback ──
const violations = [];
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
const isNet = (u) => /^(https?|wss?):$/.test(u.protocol);
/** true = allowed (loopback or not a network URL); false = recorded as a violation. */
function allowed(raw, via) {
  let u;
  try { u = new URL(typeof raw === 'string' ? raw : raw.href || raw.url); } catch { return true; }
  if (!isNet(u) || LOOPBACK.has(u.hostname)) return true;
  violations.push({ via, url: `${u.protocol}//${u.host}${u.pathname}` });
  return false;
}
const blocked = (via) => Object.assign(new Error(`app-check: non-loopback request refused (${via})`), { code: 'APPCHECK_NO_NETWORK' });
{
  const realFetch = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    const url = typeof input === 'string' || input instanceof URL ? String(input) : input.url;
    if (!allowed(url, 'fetch')) return Promise.reject(blocked('fetch'));
    return realFetch(input, init);
  };
  for (const name of ['http', 'https']) {
    const mod = require(name);
    for (const fn of ['request', 'get']) {
      const real = mod[fn];
      mod[fn] = function (a, b, c) {
        const o = typeof a === 'string' || a instanceof URL ? a : { protocol: `${name}:`, ...a };
        const url = typeof o === 'string' || o instanceof URL ? String(o) : `${o.protocol || `${name}:`}//${o.hostname || o.host || 'localhost'}${o.path || '/'}`;
        if (!allowed(url, `${name}.${fn}`)) throw blocked(`${name}.${fn}`);
        return real.call(this, a, b, c);
      };
    }
  }
}

// Reachable from the node inspector (--inspect): the driver clicks the tray and lists windows.
const hooks = { tray: null, wins: [], keys: new Map(), tooltips: [], balloons: [] };
globalThis.__appCheck = {
  trayClick: () => { for (const fn of (hooks.tray?.handlers.click || [])) fn(); return true; },
  trayTooltip: () => hooks.tray?.tooltip ?? null,
  /** Run the handler the app registered for the global hotkey ending in `+<key>` (no X server to press it). */
  press: (key) => { const hit = [...hooks.keys].find(([acc]) => acc.endsWith(`+${key}`)); if (hit) hit[1](); return !!hit; },
  windows: () => hooks.wins.filter((w) => !w.isDestroyed())
    .map((w) => ({ url: w.webContents.getURL(), visible: w.isVisible(), bounds: w.getBounds() })),
  /** PNG (base64) of a window's own paint, found by a URL fragment. */
  capture: async (frag) => {
    const w = hooks.wins.find((x) => !x.isDestroyed() && x.webContents.getURL().includes(frag));
    if (!w) return null;
    return (await w.webContents.capturePage()).toPNG().toString('base64');
  },
  show: (frag) => { const w = hooks.wins.find((x) => !x.isDestroyed() && x.webContents.getURL().includes(frag)); if (w) w.show(); return !!w; },
  /** Every non-loopback request attempted since launch (must stay empty). */
  violations: () => violations.slice(),
  clipboard: () => require('electron').clipboard.readText(),
  /** PIDs of the CPU engine's utility process (its serviceName). */
  engineProcesses: () => require('electron').app.getAppMetrics().filter((m) => m.name === 'mvp-echo-stt').map((m) => m.pid),
  /** Crash it the way a native fault would, from outside. */
  crashEngineProcess: () => { const pids = globalThis.__appCheck.engineProcesses(); for (const pid of pids) process.kill(pid, 'SIGSEGV'); return pids; },
  gpuInfo: () => require('electron').app.getGPUFeatureStatus(),
  /** For the break-it drills (test/app-e2e/drills.test.mjs): everything the tray told the user. */
  tooltips: () => hooks.tooltips.slice(),
  balloons: () => hooks.balloons.slice(),
  /** Click an item of the tray's context menu by its label. */
  menuClick: (label) => { const item = hooks.tray?.menu?.items.find((i) => i.label === label); if (item) item.click(); return !!item; },
  signalEngineProcess: (signal) => { const pids = globalThis.__appCheck.engineProcesses(); for (const pid of pids) process.kill(pid, signal); return pids; },
  crashCaptureWindow: () => { const w = hooks.wins.find((x) => !x.isDestroyed() && x.webContents.getURL().endsWith('/index.html')); if (w) w.webContents.forcefullyCrashRenderer(); return !!w; },
};

{
  const real = require('electron');
  const swap = {
    // net.fetch: loopback and the registry's archive URLs only; main-simple captures `net.fetch` at start-up.
    net: new Proxy(real.net, {
      get(t, k) {
        if (k === 'fetch') {
          return (input, init) => {
            const url = typeof input === 'string' || input instanceof URL ? String(input) : input.url;
            const routed = archiveRoutes.get(url);
            if (routed) return t.fetch(routed, init);
            if (!allowed(url, 'net.fetch')) return Promise.reject(blocked('net.fetch'));
            return t.fetch(input, init);
          };
        }
        if (k === 'request') {
          return (opts) => { const u = typeof opts === 'string' ? opts : opts.url; if (!allowed(u, 'net.request')) throw blocked('net.request'); return t.request(opts); };
        }
        const v = t[k];
        return typeof v === 'function' ? v.bind(t) : v;
      },
    }),
    // The real registration still happens; the handler is also kept so the driver can press the key.
    globalShortcut: new Proxy(real.globalShortcut, {
      get(t, k) {
        if (k === 'register') return (acc, handler) => { hooks.keys.set(acc, handler); return t.register(acc, handler); };
        const v = t[k];
        return typeof v === 'function' ? v.bind(t) : v;
      },
    }),
  };
  // Every Chromium session (renderers, net.fetch's own): cancel what is not loopback.
  real.app.on('session-created', (session) => {
    session.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] }, (details, cb) => {
      cb({ cancel: !allowed(details.url, `chromium:${details.resourceType}`) });
    });
  });
  if (E.MVP_APPCHECK_OSR === '1') {
    const Base = real.BrowserWindow;
    class OsrWindow extends Base {
      constructor(opts = {}) {
        super({ ...opts, webPreferences: { ...(opts.webPreferences || {}), offscreen: true } });
        hooks.wins.push(this);
        // An offscreen window starts 1x1: give it the size the app asked for.
        this.setSize(opts.width || 800, opts.height || 600);
      }
    }
    // No display server means no GTK status icon: a do-nothing Tray keeps tray-manager running.
    class NullTray {
      constructor() { this.destroyed = false; this.handlers = {}; hooks.tray = this; }
      setContextMenu(m) { this.menu = m; } setToolTip(t) { this.tooltip = t; hooks.tooltips.push(t); } setImage() {}
      on(ev, fn) { (this.handlers[ev] = this.handlers[ev] || []).push(fn); return this; } once() { return this; }
      removeListener() { return this; } destroy() { this.destroyed = true; } isDestroyed() { return this.destroyed; }
      getBounds() { return { x: 0, y: 0, width: 16, height: 16 }; } displayBalloon(b) { hooks.balloons.push(b.content); } popUpContextMenu() {}
    }
    // With no notification daemon, libnotify's show() blocks the main process for minutes: do nothing.
    class NullNotification {
      static isSupported() { return false; }
      show() {} close() {} on() { return this; } once() { return this; }
    }
    swap.BrowserWindow = OsrWindow;
    swap.Tray = NullTray;
    swap.Notification = NullNotification;
  }
  const proxied = new Proxy(real, { get: (t, k) => (k in swap ? swap[k] : t[k]) });
  const load = Module._load;
  Module._load = function (request, ...rest) {
    if (request === 'electron') return proxied;
    return load.call(this, request, ...rest);
  };
}

require(path.join(root, 'app/main/main-simple.js'));
