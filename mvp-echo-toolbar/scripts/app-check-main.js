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
if (E.MVP_APPCHECK_SCALED === '1') {
  const { scaleDoc } = require(path.join(root, 'testkit/fake-model-host.js'));
  const file = path.join(root, 'app/stt/model-registry.json');
  const doc = scaleDoc(require(file));
  const key = require.resolve(file);
  require.cache[key].exports = doc;
}

// Reachable from the node inspector (--inspect): the driver clicks the tray and lists windows.
const hooks = { tray: null, wins: [] };
globalThis.__appCheck = {
  trayClick: () => { for (const fn of (hooks.tray?.handlers.click || [])) fn(); return true; },
  trayTooltip: () => hooks.tray?.tooltip ?? null,
  windows: () => hooks.wins.filter((w) => !w.isDestroyed())
    .map((w) => ({ url: w.webContents.getURL(), visible: w.isVisible(), bounds: w.getBounds() })),
  /** PNG (base64) of a window's own paint, found by a URL fragment. */
  capture: async (frag) => {
    const w = hooks.wins.find((x) => !x.isDestroyed() && x.webContents.getURL().includes(frag));
    if (!w) return null;
    return (await w.webContents.capturePage()).toPNG().toString('base64');
  },
  show: (frag) => { const w = hooks.wins.find((x) => !x.isDestroyed() && x.webContents.getURL().includes(frag)); if (w) w.show(); return !!w; },
  clipboard: () => require('electron').clipboard.readText(),
  gpuInfo: () => require('electron').app.getGPUFeatureStatus(),
};

if (E.MVP_APPCHECK_OSR === '1') {
  const real = require('electron');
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
    setContextMenu() {} setToolTip(t) { this.tooltip = t; } setImage() {}
    on(ev, fn) { (this.handlers[ev] = this.handlers[ev] || []).push(fn); return this; } once() { return this; }
    removeListener() { return this; } destroy() { this.destroyed = true; } isDestroyed() { return this.destroyed; }
    getBounds() { return { x: 0, y: 0, width: 16, height: 16 }; } displayBalloon() {} popUpContextMenu() {}
  }
  const swap = { BrowserWindow: OsrWindow, Tray: NullTray };
  const proxied = new Proxy(real, { get: (t, k) => (k in swap ? swap[k] : t[k]) });
  const load = Module._load;
  Module._load = function (request, ...rest) {
    if (request === 'electron') return proxied;
    return load.call(this, request, ...rest);
  };
}

require(path.join(root, 'app/main/main-simple.js'));
