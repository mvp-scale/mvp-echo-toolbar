/** Crew 3 helper (not a test): the real main-simple.js and preload.js on a small fake Electron. */
const { EventEmitter } = require('node:events');
const Module = require('module');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { loggerStub } = require('../testkit/electron-stub');

const MAIN = require.resolve('../app/main/main-simple.js');
const PRELOAD = require.resolve('../app/preload/preload.js');
const flush = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); };

function stubModule(request, exports) {
  const id = require.resolve(request);
  require.cache[id] = { id, filename: id, loaded: true, exports };
}

/** Load the real preload with `argv` as the renderer's own. */
function loadPreload(argv = process.argv) {
  const exposed = {};
  const listeners = new Map();
  const invoked = [];
  const electron = {
    contextBridge: { exposeInMainWorld: (name, api) => { exposed[name] = api; } },
    ipcRenderer: {
      invoke: (...a) => { invoked.push(a); return Promise.resolve(); },
      on: (c, fn) => { listeners.set(c, [...(listeners.get(c) || []), fn]); },
      removeAllListeners: (c) => { listeners.delete(c); },
      removeListener: (c, fn) => { listeners.set(c, (listeners.get(c) || []).filter((f) => f !== fn)); },
    },
  };
  const load = Module._load;
  const log = console.log;
  const savedArgv = process.argv;
  Module._load = function (request, ...rest) { return request === 'electron' ? electron : load.call(this, request, ...rest); };
  console.log = () => {};
  process.argv = argv;
  try {
    delete require.cache[PRELOAD];
    require(PRELOAD);
  } finally {
    process.argv = savedArgv;
    Module._load = load;
    console.log = log;
  }
  const emit = (channel, ...args) => { for (const fn of listeners.get(channel) || []) fn({}, ...args); };
  return { exposed, emit, invoked };
}

/**
 * @param {object} o
 * @param {object} o.t          node:test context (timers are mocked on it)
 * @param {Function[]} o.cleanups  run these after the test
 * @param {string[]} [o.argv]   extra CLI flags
 * @param {object} [o.files]    userData files: name -> raw text
 * @param {boolean} [o.welcome] true leaves the welcome screen due
 */
async function loadMain({ t, cleanups, argv = [], files = {}, welcome = false }) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'l3-main-'));
  const userData = path.join(root, 'userData');
  const tmp = path.join(root, 'tmp');
  fs.mkdirSync(userData);
  fs.mkdirSync(tmp);
  const env = { TMPDIR: process.env.TMPDIR, TEMP: process.env.TEMP, TMP: process.env.TMP, LOCALAPPDATA: process.env.LOCALAPPDATA };
  process.env.TMPDIR = tmp; process.env.TEMP = tmp; process.env.TMP = tmp; // os.tmpdir() reads TEMP/TMP on Windows
  delete process.env.LOCALAPPDATA;
  const savedArgv = process.argv;
  process.argv = [...savedArgv, ...argv];
  if (!welcome) fs.writeFileSync(path.join(userData, 'welcome-config.json'), JSON.stringify({ dismissedVersion: '9.9.9' }));
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(userData, name), text);

  const h = { userData, tmp, windows: [], handlers: new Map(), logs: [] };
  class WebContents extends EventEmitter {
    constructor() { super(); this.sent = []; this.loading = true; }
    send(channel, ...args) { this.sent.push([channel, ...args]); }
    isLoading() { return this.loading; }
    setWindowOpenHandler() {}
    openDevTools() {}
  }
  class BrowserWindow extends EventEmitter {
    constructor(opts) { super(); this.opts = opts; this.webContents = new WebContents(); this.destroyed = false; this.visible = false; h.windows.push(this); }
    loadFile() {}
    loadURL() {}
    isDestroyed() { return this.destroyed; }
    destroy() { this.destroyed = true; }
    close() { this.destroy(); }
    show() { this.visible = true; }
    hide() { this.visible = false; }
    focus() {}
    isVisible() { return this.visible; }
    getBounds() { return { x: 0, y: 0, width: 380, height: 300 }; }
    setPosition() {}
  }
  class Tray {
    setToolTip() {}
    setImage() {}
    on() {}
    setContextMenu() {}
    getBounds() { return { x: 0, y: 1000, width: 20, height: 20 }; }
    destroy() {}
  }
  const app = Object.assign(new EventEmitter(), {
    getPath: (n) => (n === 'userData' ? userData : tmp),
    getVersion: () => '9.9.9',
    isPackaged: true,
    requestSingleInstanceLock: () => true,
    quit() {}, exit() {}, relaunch() {},
    whenReady: () => Promise.resolve(),
    commandLine: { appendSwitch() {} },
  });
  const shortcuts = new Map();
  const electron = {
    app, BrowserWindow, Tray,
    powerMonitor: new EventEmitter(),
    globalShortcut: {
      register: (a, fn) => { shortcuts.set(a, fn); return true; },
      isRegistered: (a) => shortcuts.has(a),
      unregisterAll: () => shortcuts.clear(),
    },
    Menu: { buildFromTemplate: (x) => x },
    nativeImage: { createFromPath: () => ({}) },
    ipcMain: { handle: (c, fn) => h.handlers.set(c, fn) },
    screen: { getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1040 } }) },
    session: { defaultSession: { setPermissionRequestHandler() {}, webRequest: { onHeadersReceived() {} } } },
    clipboard: { writeText() {}, readText: () => '' },
    net: { fetch: async () => { throw new Error('no network in tests'); } },
  };
  class EngineManager {
    constructor() { this.state = { engine: 'local', modelId: 'local-fast' }; }
    setupIPC() {}
    setStateBroadcaster() {}
    async initializeAndSignalReady() { return { adapter: 'local-sidecar' }; }
    abortInitialization() {}
    reportDownloadProgress() {}
    getLastTranscription() { return { text: '' }; }
    noteRendererLost() {}
    // What the selection controller (app/main/model-selection.js) needs of the engine.
    setSelectionController(sel) { this._selection = sel; }
    onGpuReport() { return () => {}; }
    releaseGpu() {}
    noteProof() {}
    async commitModel(modelId) {
      this.state = { ...this.state, modelId, engine: modelId.startsWith('local-') ? 'local' : 'remote' };
      return { success: true, modelId };
    }
    switchModel(modelId) { return this._selection.switchAndWait(modelId); }
    get localSidecarAdapter() { return { probe: async () => ({ success: true }) }; }
    get remoteAdapter() { return { listModels: async () => [] }; }
  }
  const electronId = require.resolve('electron');
  require.cache[electronId] = { id: electronId, filename: electronId, loaded: true, exports: electron };
  stubModule('../app/stt/engine-manager', { EngineManager });
  stubModule('../app/main/logger', loggerStub((...a) => h.logs.push(a.map(String).join(' ')), {
    getLogPath: () => path.join(tmp, 'x.log'),
  }));
  delete require.cache[require.resolve('../app/main/tray-manager')];
  delete require.cache[MAIN];
  const processListeners = ['uncaughtException', 'unhandledRejection'].map((e) => [e, process.listeners(e)]);
  cleanups.push(() => {
    for (const [event, before] of processListeners) {
      for (const l of process.listeners(event)) if (!before.includes(l)) process.removeListener(event, l);
    }
    for (const [k, v] of Object.entries(env)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    process.argv = savedArgv;
    fs.rmSync(root, { recursive: true, force: true });
  });

  require(MAIN);
  await flush();
  const capture = () => h.windows.filter((w) => w.opts.width === 1).at(-1);
  Object.assign(h, {
    app,
    capture,
    openPopup: () => app.emit('second-instance', {}, []),
    read: (name) => JSON.parse(fs.readFileSync(path.join(userData, name), 'utf8')),
    invoke: (channel, ...args) => h.handlers.get(channel)({}, ...args),
    sent: (channel) => capture().webContents.sent.filter(([c]) => c === channel),
  });
  capture().webContents.loading = false;
  capture().webContents.emit('did-finish-load');
  await flush();
  return h;
}

module.exports = { loadMain, loadPreload };
