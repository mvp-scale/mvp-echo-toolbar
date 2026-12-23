/**
 * Area D — main-process lifecycle, exercised through the REAL main-simple.js
 * against a fake Electron. Every defect in this app has been in the wiring, so
 * this drives the wiring: crash, press, second launch, resume, quit.
 */
const { test, describe, afterEach } = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { loggerStub } = require('../testkit/electron-stub');

const MAIN = require.resolve('../app/main/main-simple.js');
const flush = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); };
const DEFAULT_ACCEL = 'CommandOrControl+Alt+Z';
// Captured before any test fakes the clock: disk work needs real time.
const realSetTimeout = setTimeout;
const pause = (ms) => new Promise((r) => realSetTimeout(r, ms));
/** READ_ATTEMPTS in app/stt/atomic-json.js: this many failed reads is "unreadable". */
const READS_BEFORE_UNREADABLE = 4;
const cleanups = [];
afterEach(() => { while (cleanups.length) cleanups.pop()(); });

function stubModule(request, exports) {
  const id = require.resolve(request);
  require.cache[id] = { id, filename: id, loaded: true, exports };
}

/**
 * @param {object} o
 * @param {object} o.t            node:test context (timers are mocked on it)
 * @param {string[]} [o.argv]     extra CLI flags
 * @param {boolean} [o.gotLock]
 * @param {object} [o.files]      userData files: name -> raw text
 * @param {Function} [o.register] (accel) -> boolean, may throw
 */
async function loadMain({ t, argv = [], gotLock = true, files = {}, register, tmpFiles = [], boot = true, state, setup } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'd-main-'));
  const userData = path.join(root, 'userData');
  const tmp = path.join(root, 'tmp');
  fs.mkdirSync(userData);
  fs.mkdirSync(tmp);
  const env = { TMPDIR: process.env.TMPDIR, TEMP: process.env.TEMP, TMP: process.env.TMP, LOCALAPPDATA: process.env.LOCALAPPDATA };
  process.env.TMPDIR = tmp; process.env.TEMP = tmp; process.env.TMP = tmp; // os.tmpdir() reads TEMP/TMP on Windows
  delete process.env.LOCALAPPDATA;
  // The models directory main will use (no LOCALAPPDATA, so under userData).
  const modelsDir = path.join(userData, 'mvp-echo-toolbar', 'models');
  const savedArgv = process.argv;
  process.argv = [...savedArgv, ...argv];
  fs.writeFileSync(path.join(userData, 'welcome-config.json'), JSON.stringify({ dismissedVersion: '9.9.9' }));
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(userData, name), text);
  for (const name of tmpFiles) fs.writeFileSync(path.join(tmp, name), 'audio');

  const h = {
    userData, tmp, modelsDir, windows: [], handlers: new Map(), shortcuts: new Map(), logs: [],
    exits: [], quits: 0, relaunches: 0, clearLogs: 0, flushes: 0, engines: [], tray: null,
    clipboardThrows: false, fetches: 0,
  };

  class WebContents extends EventEmitter {
    constructor() { super(); this.sent = []; this.loading = true; this.forced = 0; }
    send(channel, ...args) { this.sent.push([channel, ...args]); }
    isLoading() { return this.loading; }
    setWindowOpenHandler() {}
    openDevTools() {}
    forcefullyCrashRenderer() { this.forced++; this.emit('render-process-gone', {}, { reason: 'killed', exitCode: 1 }); }
  }
  class BrowserWindow extends EventEmitter {
    constructor(opts) {
      super(); this.opts = opts; this.webContents = new WebContents();
      this.destroyed = false; this.visible = false; h.windows.push(this);
    }
    loadFile() {}
    loadURL() {}
    isDestroyed() { return this.destroyed; }
    destroy() { if (this.destroyed) return; this.destroyed = true; this.emit('closed'); }
    close() { this.destroy(); }
    show() { this.visible = true; }
    showInactive() { this.visible = true; }
    hide() { this.visible = false; this.focused = false; }
    focus() { this.focused = true; }
    isFocused() { return !!this.focused; }
    isVisible() { return this.visible; }
    getBounds() { return { x: 0, y: 0, width: 380, height: 300 }; }
    setPosition() {}
  }
  class Tray {
    constructor() { this.tooltips = []; this.menu = []; h.tray = this; }
    setToolTip(s) { this.tooltips.push(s); }
    setImage() {}
    on() {}
    setContextMenu(m) { this.menu = m; }
    getBounds() { return { x: 0, y: 1000, width: 20, height: 20 }; }
    destroy() {}
  }
  const app = Object.assign(new EventEmitter(), {
    getPath: (n) => (n === 'userData' ? userData : tmp),
    getVersion: () => '9.9.9',
    isPackaged: true,
    requestSingleInstanceLock: () => gotLock,
    quit: () => { h.quits++; },
    exit: (code) => { h.exits.push(code); },
    relaunch: () => { h.relaunches++; },
    whenReady: () => Promise.resolve(),
    commandLine: { appendSwitch() {} },
  });
  const powerMonitor = new EventEmitter();
  const globalShortcut = {
    register: (accel, fn) => {
      const ok = register ? register(accel) : true;
      if (ok) h.shortcuts.set(accel, fn);
      return ok;
    },
    isRegistered: (accel) => h.shortcuts.has(accel),
    unregisterAll: () => h.shortcuts.clear(),
  };
  h.notifications = [];
  h.toasts = [];
  h.balloons = [];
  h.appUserModelId = null;
  app.setAppUserModelId = (id) => { h.appUserModelId = id; };
  Tray.prototype.displayBalloon = (o) => h.balloons.push(o);
  class Notification extends EventEmitter {
    constructor(o) { super(); this.o = o; h.toasts.push(this); }
    static isSupported() { return true; }
    show() { h.notifications.push(this.o); }
  }
  const electron = {
    app, BrowserWindow, Tray, powerMonitor, globalShortcut, Notification,
    Menu: { buildFromTemplate: (x) => x },
    nativeImage: { createFromPath: () => ({}) },
    ipcMain: { handle: (c, fn) => h.handlers.set(c, fn) },
    screen: { getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1040 } }) },
    session: { defaultSession: { setPermissionRequestHandler() {}, webRequest: { onHeadersReceived() {} } } },
    clipboard: {
      writeText: (s) => { if (h.clipboardThrows) throw new Error('clipboard busy'); h.clip = s; },
      readText: () => h.clip,
    },
    net: { fetch: async () => { h.fetches++; throw new Error('no network in tests'); } },
  };
  class EngineManager {
    constructor() { this.rendererLost = 0; this.aborted = []; this.state = state || { engine: 'local', modelId: 'local-fast' }; h.engines.push(this); }
    setupIPC() {}
    setStateBroadcaster() {}
    async initializeAndSignalReady() { return { adapter: 'local-sidecar' }; }
    abortInitialization(r) { this.aborted.push(r); }
    reportDownloadProgress() {}
    getLastTranscription() { return { text: 'hello' }; }
    noteRendererLost() { this.rendererLost++; }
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
    clearLog: () => { h.clearLogs++; },
    getLogPath: () => path.join(tmp, 'x.log'),
    flushSync: () => { h.flushes++; },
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

  if (setup) setup({ userData, modelsDir });
  require(MAIN);
  await flush();

  Object.assign(h, {
    app, powerMonitor, globalShortcut,
    engine: () => h.engines[0],
    captures: () => h.windows.filter((w) => w.opts.width === 1),
    capture: () => h.captures().at(-1),
    tooltip: () => h.tray.tooltips.at(-1),
    finishLoad: async (win = h.capture()) => { win.webContents.loading = false; win.webContents.emit('did-finish-load'); await flush(); },
    crash: async (reason = 'crashed', win = h.capture()) => { win.webContents.emit('render-process-gone', {}, { reason, exitCode: 5 }); await flush(); },
    press: async (accel = DEFAULT_ACCEL) => { h.shortcuts.get(accel)(); t.mock.timers.tick(600); await flush(); },
    sent: (channel, win = h.capture()) => win.webContents.sent.filter(([c]) => c === channel),
    invoke: (channel, ...args) => h.handlers.get(channel)({}, ...args),
    logged: (re) => h.logs.some((l) => re.test(l)),
    tick: async (ms) => { t.mock.timers.tick(ms); await flush(); },
  });
  if (boot && gotLock && h.captures().length) await h.finishLoad();
  return h;
}

describe('MP-09 — a second launch touches nothing', () => {
  test('the lock is checked before the log is cleared, temp audio swept or managers built', async (t) => {
    const h = await loadMain({ t, gotLock: false, tmpFiles: ['mvp-echo-audio-1-aa.webm'] });
    assert.strictEqual(h.quits, 1);
    assert.strictEqual(h.clearLogs, 0, "the running instance's log must survive");
    assert.ok(fs.existsSync(path.join(h.tmp, 'mvp-echo-audio-1-aa.webm')), "the in-flight recording must survive");
    assert.strictEqual(h.engines.length, 0);
  });

  test('the first instance still clears its log and sweeps orphans', async (t) => {
    const h = await loadMain({ t, tmpFiles: ['mvp-echo-audio-1-aa.webm'] });
    assert.strictEqual(h.clearLogs, 1);
    assert.ok(!fs.existsSync(path.join(h.tmp, 'mvp-echo-audio-1-aa.webm')));
  });
});

describe('startup sweep of temp audio', () => {
  test('removes dictation .wav and .webm, and nothing that is not the app\'s own audio', async (t) => {
    const own = ['mvp-echo-audio-1-aa.webm', 'mvp-echo-audio-1-aa.wav', 'mvp-echo-audio-live-2-bb.wav'];
    const other = ['someone-else.wav', 'mvp-echo-audio-notes.txt'];
    const h = await loadMain({ t, tmpFiles: [...own, ...other] });
    for (const name of own) assert.ok(!fs.existsSync(path.join(h.tmp, name)), `${name} swept`);
    for (const name of other) assert.ok(fs.existsSync(path.join(h.tmp, name)), `${name} kept`);
  });
});

describe('a lost capture window says what was lost', () => {
  const lost = (h) => h.notifications.filter((n) => /recording/i.test(n.body) && /lost/i.test(n.body));

  for (const [name, arrange] of [
    ['while recording', (h) => h.invoke('tray:update-state', 'recording')],
    ['while processing', (h) => h.invoke('tray:update-state', 'processing')],
    ['with a kept recording', (h) => h.invoke('capture:retry-available', true)],
  ]) {
    test(`${name}: a notification is shown`, async (t) => {
      const h = await loadMain({ t });
      await arrange(h);
      await h.crash();
      assert.strictEqual(lost(h).length, 1, JSON.stringify(h.notifications));
    });
  }

  test('the tray says it first, and a toast that fails becomes a tray balloon', async (t) => {
    const h = await loadMain({ t });
    assert.strictEqual(h.appUserModelId, 'com.mvpecho.toolbar');
    await h.press();
    await h.invoke('tray:update-state', 'recording');
    await h.crash();
    assert.ok(h.tray.menu.some((i) => /lost/i.test(i.label || '')), 'the tray menu carries the notice');
    assert.deepStrictEqual(h.balloons, []);
    h.toasts.at(-1).emit('failed', {}, 'no start menu shortcut');
    assert.strictEqual(h.balloons.length, 1);
    assert.match(h.balloons[0].content, /lost/i);
  });

  test('while idle: no notification', async (t) => {
    const h = await loadMain({ t });
    await h.crash();
    assert.deepStrictEqual(h.notifications, []);
  });

  test('during a countdown the popup is told it ended', async (t) => {
    const h = await loadMain({ t });
    h.app.emit('second-instance', {}, []);
    const popup = h.windows.find((w) => w.opts.width === 380);
    await h.invoke('countdown:update', { active: true, remaining: 30, total: 600 });
    await h.crash();
    assert.deepStrictEqual(h.sent('countdown-update', popup).at(-1), ['countdown-update', { active: false }]);
  });
});

describe('a second launch checks the capture window', () => {
  test('a capture window that vanished without an event is rebuilt', async (t) => {
    const h = await loadMain({ t });
    h.capture().destroy();
    h.app.emit('second-instance', {}, []);
    await flush();
    assert.strictEqual(h.captures().length, 2);
  });

  test('with the rebuild budget used up the user is notified', async (t) => {
    const h = await loadMain({ t });
    for (let i = 0; i < 3; i++) { await h.crash(); await h.finishLoad(); }
    assert.deepStrictEqual(h.notifications, []);
    await h.crash();
    assert.strictEqual(h.notifications.length, 1);
    assert.match(h.notifications[0].body, /quit and start/i);
    h.app.emit('second-instance', {}, []);
    await flush();
    assert.strictEqual(h.captures().length, 4, 'no rebuild past the budget');
    assert.strictEqual(h.notifications.length, 2);
  });
});

describe('MP-07 — a bad shortcut never leaves a zombie', () => {
  for (const [name, shortcut] of [['null', null], ['a number', 42], ['empty', ''], ['unparsable', 'Foo+Bar']]) {
    test(`${name}: startup completes on the default accelerator`, async (t) => {
      const h = await loadMain({
        t,
        files: { 'app-config.json': JSON.stringify({ shortcut }) },
        register: (a) => { if (a !== DEFAULT_ACCEL) throw new TypeError('conversion failure'); return true; },
      });
      assert.ok(h.shortcuts.has(DEFAULT_ACCEL), 'default hotkey registered');
      assert.match(h.tooltip(), /Ready \(Ctrl\+Alt\+Z\)/);
    });
  }

  test('any other startup throw lands in the error state and releases IPC waiters', async (t) => {
    const h = await loadMain({ t, boot: false, register: () => true });
    // Force a throw after the tray exists: the engine rejects.
    h.engine().initializeAndSignalReady = async () => { throw new Error('boom'); };
    await h.finishLoad();
    assert.match(h.tooltip(), /Startup failed/);
    assert.strictEqual(h.engine().aborted.length, 1);
  });
});

describe('MP-04 — renderer crash recovery is bounded over time', () => {
  test('crash-after-load loops stop, and the tray does not claim Ready', async (t) => {
    const h = await loadMain({ t });
    for (let i = 0; i < 8; i++) {
      const win = h.capture();
      if (win.isDestroyed()) break;
      await h.crash('oom', win);
      if (h.capture() === win) break;
      await h.finishLoad(); // every rebuild loads fine, then crashes again
      await h.tick(1000);
    }
    assert.strictEqual(h.captures().length, 4, '1 original + 3 rebuilds in the window');
    assert.match(h.tooltip(), /Recording unavailable/);
    await h.press();
    assert.match(h.tooltip(), /Recording unavailable/);
    assert.strictEqual(h.sent('global-shortcut-toggle').length, 0);
    assert.ok(h.logged(/not recreating/i));
  });

  test('the budget refills once the window has passed', async (t) => {
    const h = await loadMain({ t });
    for (let i = 0; i < 6; i++) {
      await h.crash();
      await h.finishLoad();
      await h.tick(11 * 60_000);
    }
    assert.strictEqual(h.captures().length, 7);
    assert.match(h.tooltip(), /Ready/);
  });

  test('a rebuild shows Starting until it loads, tells the engine, and drops the retry item', async (t) => {
    const h = await loadMain({ t });
    await h.invoke('capture:retry-available', true);
    assert.ok(h.tray.menu.some((m) => /retry last/i.test(m.label || '')));
    await h.crash();
    assert.match(h.tooltip(), /Starting/);
    assert.strictEqual(h.engine().rendererLost, 1);
    assert.ok(!h.tray.menu.some((m) => /retry last/i.test(m.label || '')));
    await h.finishLoad();
    assert.match(h.tooltip(), /Ready/);
  });

  test('clean-exit is not respawned', async (t) => {
    const h = await loadMain({ t });
    await h.crash('clean-exit');
    assert.strictEqual(h.captures().length, 1);
    assert.doesNotMatch(h.tooltip(), /Ready/);
  });

  test('after too many rebuilds it tries again later by itself', async (t) => {
    const h = await loadMain({ t });
    for (let i = 0; i < 3; i++) { await h.crash(); await h.finishLoad(); }
    await h.crash();
    assert.strictEqual(h.captures().length, 4);
    assert.match(h.tooltip(), /Recording unavailable: will retry/);
    await h.tick(11 * 60_000);
    assert.strictEqual(h.captures().length, 5);
    await h.finishLoad();
    assert.match(h.tooltip(), /Ready/);
  });

  test('--no-capture-recovery switches rebuilding off', async (t) => {
    const h = await loadMain({ t, argv: ['--no-capture-recovery'] });
    await h.crash();
    assert.strictEqual(h.captures().length, 1);
    assert.match(h.tooltip(), /Recording unavailable/);
  });

  test('replacing a window that is still alive yields exactly one new one, even if the old one reports gone', async (t) => {
    const h = await loadMain({ t });
    const old = h.capture();
    const destroy = old.destroy.bind(old);
    old.destroy = () => { old.webContents.emit('render-process-gone', {}, { reason: 'killed' }); destroy(); };
    // A failed page load leaves the window alive but dead to the app.
    old.webContents.emit('did-fail-load', {}, -6, 'ERR_FILE_NOT_FOUND', 'file://x', true);
    h.powerMonitor.emit('resume');
    await h.tick(10_000);
    assert.strictEqual(h.captures().length, 2);
    assert.strictEqual(h.engine().rendererLost, 1);
    await h.finishLoad();
    await h.press();
    assert.strictEqual(h.sent('global-shortcut-toggle').length, 1);
  });

  test('a late closed event from the old window does not drop the new one', async (t) => {
    const h = await loadMain({ t });
    const old = h.capture();
    await h.crash();
    await h.finishLoad();
    old.emit('closed');
    await h.press();
    assert.strictEqual(h.sent('global-shortcut-toggle').length, 1);
  });
});

describe('MP-05 — a press that cannot be delivered is not silently sent', () => {
  test('during a rebuild: not sent into the loading window, tray says busy, logged', async (t) => {
    const h = await loadMain({ t });
    await h.crash();
    await h.press();
    assert.strictEqual(h.sent('global-shortcut-toggle').length, 0);
    assert.match(h.tooltip(), /Starting/);
    assert.ok(h.logged(/dropped|ignor/i));
    await h.finishLoad();
    await h.press();
    assert.strictEqual(h.sent('global-shortcut-toggle').length, 1);
  });

  test('capture window destroyed without a crash event: press shows an error', async (t) => {
    const h = await loadMain({ t });
    const win = h.capture();
    win.destroy();
    await h.press();
    assert.match(h.tooltip(), /Error|Starting/);
    assert.ok(h.logged(/dropped/i));
  });
});

describe('MP-06 — hotkey registration failure is detected and rechecked on resume', () => {
  test('failed at launch, restored on resume', async (t) => {
    let free = false;
    const h = await loadMain({ t, register: () => free });
    assert.ok(h.logged(/another application/i));
    free = true;
    h.powerMonitor.emit('resume');
    await flush();
    assert.ok(h.shortcuts.has(DEFAULT_ACCEL));
    await h.press();
    assert.strictEqual(h.sent('global-shortcut-toggle').length, 1);
  });

  test('a registration lost while asleep is re-registered on unlock', async (t) => {
    const h = await loadMain({ t });
    h.shortcuts.clear();
    h.powerMonitor.emit('unlock-screen');
    await flush();
    assert.ok(h.shortcuts.has(DEFAULT_ACCEL));
  });
});

describe('MP-12 — the failures that stop a tray app are observed', () => {
  test('only a sleep resume tells the capture window; unlock does not', async (t) => {
    const h = await loadMain({ t });
    h.powerMonitor.emit('resume');
    h.powerMonitor.emit('unlock-screen');
    await flush();
    assert.deepStrictEqual(h.sent('capture:system-resume').map(([, d]) => d.reason), ['resume']);
    h.powerMonitor.emit('suspend');
    h.powerMonitor.emit('lock-screen');
    assert.ok(h.logged(/suspend/i) && h.logged(/lock-screen/i));
  });

  test('a GPU process death is logged and creates or kills nothing', async (t) => {
    const h = await loadMain({ t });
    h.app.emit('child-process-gone', {}, { type: 'GPU', reason: 'crashed', exitCode: 9 });
    await flush();
    assert.ok(h.logged(/GPU.*crashed/));
    assert.strictEqual(h.captures().length, 1);
  });

  test('resume with the capture window missing rebuilds it', async (t) => {
    const h = await loadMain({ t });
    h.capture().destroy();
    h.powerMonitor.emit('resume');
    await flush();
    assert.strictEqual(h.captures().length, 2);
  });

  test('--no-capture-recovery: an unresponsive window is only logged', async (t) => {
    const h = await loadMain({ t, argv: ['--no-capture-recovery'] });
    h.capture().webContents.emit('unresponsive');
    await h.tick(10 * 60_000);
    assert.strictEqual(h.capture().webContents.forced, 0);
    assert.ok(h.logged(/unresponsive/i));
  });

  test('a frozen capture window is rebuilt by default, only if it stays hung', async (t) => {
    const h = await loadMain({ t });
    const win = h.capture();
    win.webContents.emit('unresponsive');
    await h.tick(30_000);
    win.webContents.emit('responsive');
    await h.tick(120_000);
    assert.strictEqual(win.webContents.forced, 0);
    win.webContents.emit('unresponsive');
    await h.tick(60_000);
    assert.strictEqual(win.webContents.forced, 1);
    assert.strictEqual(h.captures().length, 2);
  });

  test('a frozen window that holds a recording is left alone until it no longer does', async (t) => {
    const h = await loadMain({ t });
    const win = h.capture();
    await h.invoke('tray:update-state', 'recording');
    win.webContents.emit('unresponsive');
    await h.tick(10 * 60_000);
    assert.strictEqual(win.webContents.forced, 0);
    await h.invoke('tray:update-state', 'ready');
    await h.tick(60_000);
    assert.strictEqual(win.webContents.forced, 1);
  });

  test('the countdown popup never takes the focus, and goes away with the countdown unless the user is in it', async (t) => {
    const h = await loadMain({ t });
    const asking = h.invoke('countdown:update', { active: true }); await flush();
    const popup = h.windows.find((w) => w.opts.width === 380);
    popup.emit('ready-to-show'); await asking;
    assert.ok(popup.visible && !popup.focused);
    assert.strictEqual(popup.opts.type, 'toolbar', 'a tool window: Windows does not tie it to one virtual desktop');
    await h.invoke('countdown:update', { active: false });
    assert.ok(!popup.visible);
    await h.invoke('countdown:update', { active: true }); popup.focus();
    await h.invoke('countdown:update', { active: false });
    assert.ok(popup.visible);
  });

  test('a crashed popup is discarded and no longer blocks hide-on-blur', async (t) => {
    const h = await loadMain({ t });
    const asking = h.invoke('countdown:update', { active: true });
    await flush();
    const popup = h.windows.find((w) => w.opts.width === 380);
    popup.emit('ready-to-show');
    await asking;
    popup.webContents.emit('render-process-gone', {}, { reason: 'crashed' });
    assert.ok(popup.isDestroyed());
    assert.ok(h.logged(/popup.*gone/i));
  });
});

describe('MP-11 — quit is bounded and nothing is recreated during it', () => {
  test('before-quit kills tracked children and stops recreation', async (t) => {
    const h = await loadMain({ t });
    const { trackChild } = require('../app/main/child-registry');
    let killed = 0;
    trackChild(Object.assign(new EventEmitter(), { pid: 1, kill: () => { killed++; return true; } }));
    h.app.emit('before-quit', {});
    assert.strictEqual(killed, 1);
    const before = h.windows.length;
    await h.crash('killed');
    await h.invoke('countdown:update', { active: true });
    h.powerMonitor.emit('resume');
    await flush();
    assert.strictEqual(h.windows.length, before);
  });

  test('a quit that does not finish is forced after the watchdog, log flushed first', async (t) => {
    const h = await loadMain({ t });
    h.app.emit('before-quit', {});
    await h.tick(4000);
    assert.deepStrictEqual(h.exits, []);
    const flushed = h.flushes;
    await h.tick(10_000);
    assert.deepStrictEqual(h.exits, [0]);
    assert.ok(h.flushes > flushed);
    assert.strictEqual(h.relaunches, 0);
  });

  test('--no-quit-watchdog switches the forced exit off', async (t) => {
    const h = await loadMain({ t, argv: ['--no-quit-watchdog'] });
    h.app.emit('before-quit', {});
    await h.tick(60_000);
    assert.deepStrictEqual(h.exits, []);
  });
});

describe('retry last recording — tray menu', () => {
  test('the menu item sends capture:retry-last to the capture window', async (t) => {
    const h = await loadMain({ t });
    await h.invoke('capture:retry-available', true);
    h.tray.menu.find((m) => /retry last/i.test(m.label || '')).click();
    assert.strictEqual(h.sent('capture:retry-last').length, 1);
    await h.invoke('capture:retry-available', false);
    assert.ok(!h.tray.menu.some((m) => /retry last/i.test(m.label || '')));
  });
});

describe('MP-20 — main config files', () => {
  const read = (h, n) => JSON.parse(fs.readFileSync(path.join(h.userData, n), 'utf8'));

  test('app-config:set keeps a last-good copy', async (t) => {
    const h = await loadMain({ t });
    await h.invoke('app-config:set', { micIdleReleaseMs: 60000 });
    await h.invoke('app-config:set', { micIdleReleaseMs: 90000 });
    assert.strictEqual(read(h, 'app-config.json.bak').micIdleReleaseMs, 60000);
  });

  test('a torn app-config.json falls back to the last good copy and is not reset', async (t) => {
    const h = await loadMain({
      t,
      files: {
        'app-config.json': '{"shortcut": "Ctrl+Al',
        'app-config.json.bak': JSON.stringify({ shortcut: 'Ctrl+Alt+Q', micReadinessMode: 'release-each' }),
      },
    });
    assert.ok(h.shortcuts.has('Ctrl+Alt+Q'));
    assert.strictEqual((await h.invoke('app-config:get')).micReadinessMode, 'release-each');
  });

  test('a torn file with no backup is left on disk', async (t) => {
    const h = await loadMain({ t, files: { 'app-config.json': '{"shortc' } });
    assert.strictEqual(fs.readFileSync(path.join(h.userData, 'app-config.json'), 'utf8'), '{"shortc');
    assert.ok(h.shortcuts.has(DEFAULT_ACCEL));
  });

  test('a damaged app-config with no backup is still there after a settings save', async (t) => {
    const h = await loadMain({ t, files: { 'app-config.json': '{"shortcut":"Ctrl+Al' } });
    assert.strictEqual((await h.invoke('app-config:set', { micIdleReleaseMs: 60000 })).success, true);
    assert.strictEqual(fs.readFileSync(path.join(h.userData, 'app-config.json.corrupt'), 'utf8'), '{"shortcut":"Ctrl+Al');
  });

  test('a locked app-config.json is not saved over; once free, a save builds on it', async (t) => {
    const original = fs.readFileSync;
    const unlock = () => { fs.readFileSync = original; };
    cleanups.push(unlock);
    fs.readFileSync = (p, ...rest) => {
      if (String(p).endsWith(`${path.sep}app-config.json`)) throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
      return original(p, ...rest);
    };
    const stored = JSON.stringify({ shortcut: 'Ctrl+Alt+Q' });
    const h = await loadMain({ t, files: { 'app-config.json': stored } });
    assert.strictEqual((await h.invoke('app-config:set', { micIdleReleaseMs: 60000 })).success, false);
    unlock();
    assert.strictEqual(fs.readFileSync(path.join(h.userData, 'app-config.json'), 'utf8'), stored);
    assert.strictEqual((await h.invoke('app-config:set', { micIdleReleaseMs: 60000 })).success, true);
    assert.strictEqual(read(h, 'app-config.json').shortcut, 'Ctrl+Alt+Q');
  });

  test('app-config:set rejects bad values for known keys, structurally', async (t) => {
    const h = await loadMain({ t });
    for (const bad of [{ shortcut: null }, { shortcut: '' }, { micReadinessMode: 'x' }, { micIdleReleaseMs: -1 }, null, 'str']) {
      const res = await h.invoke('app-config:set', bad);
      assert.strictEqual(res.success, false, JSON.stringify(bad));
    }
    assert.strictEqual(read(h, 'app-config.json').shortcut, DEFAULT_ACCEL);
    assert.strictEqual((await h.invoke('app-config:set', { custom: 1 })).success, true);
  });

  test('handlers answer {success:false} instead of rejecting', async (t) => {
    const h = await loadMain({ t });
    h.clipboardThrows = true;
    assert.strictEqual((await h.invoke('welcome:set-preference', null)).success, false);
  });

  test('a torn welcome-config.json is read from its backup at startup', async (t) => {
    const welcomes = (h) => h.windows.filter((w) => w.opts.center).length;
    const restored = await loadMain({ t, files: {
      'welcome-config.json': '{"dism',
      'welcome-config.json.bak': JSON.stringify({ dismissedVersion: '9.9.9' }),
    } });
    assert.strictEqual(welcomes(restored), 0, 'the dismissal survived');
  });

  test('a torn welcome-config.json with no backup shows the welcome again', async (t) => {
    const h = await loadMain({ t, files: { 'welcome-config.json': '{"dism' } });
    assert.strictEqual(h.windows.filter((w) => w.opts.center).length, 1);
  });
});

describe('MP-04 / MP-05 — a crash before the first load finishes', () => {
  test('the replacement window still ends up with a working hotkey', async (t) => {
    const h = await loadMain({ t, boot: false });
    await h.crash();
    await h.finishLoad();
    await h.tick(15_000); // the first window's load wait gives up
    assert.match(h.tooltip(), /Ready/);
    await h.press();
    assert.strictEqual(h.sent('global-shortcut-toggle').length, 1);
  });
});

describe('MP-07 — a replacement window that comes up after the load wait gave up', () => {
  test('startup carries on: not stuck on "Startup failed"', async (t) => {
    const h = await loadMain({ t, boot: false });
    await h.crash(); // the replacement is still loading
    await h.tick(15_000);
    assert.match(h.tooltip(), /Startup failed/);
    assert.strictEqual(h.engine().aborted.length, 1);
    await h.finishLoad();
    assert.match(h.tooltip(), /Ready/);
    await h.press();
    assert.strictEqual(h.sent('global-shortcut-toggle').length, 1);
  });

  test('a window made after that, from a later crash, does the same', async (t) => {
    const h = await loadMain({ t, boot: false });
    await h.tick(15_000);
    await h.crash();
    await h.finishLoad();
    assert.match(h.tooltip(), /Ready/);
    await h.press();
    assert.strictEqual(h.sent('global-shortcut-toggle').length, 1);
  });

  test('the error page of a failed load does not count as coming up', async (t) => {
    const h = await loadMain({ t, boot: false });
    h.capture().webContents.emit('did-fail-load', {}, -6, 'ERR_FILE_NOT_FOUND', 'x', true);
    await flush();
    await h.finishLoad();
    assert.match(h.tooltip(), /Startup failed|Recording unavailable/);
  });
});

describe('wiring that must not be dropped', () => {
  test('a second launch re-registers a lost hotkey', async (t) => {
    const h = await loadMain({ t });
    h.shortcuts.clear();
    h.app.emit('second-instance', {}, []);
    await flush();
    assert.ok(h.shortcuts.has(DEFAULT_ACCEL));
  });

  test('before-quit aborts a download in flight and removes its .part', async (t) => {
    const h = await loadMain({ t });
    const { downloadFile } = require('../app/main/model-downloader');
    const dest = path.join(h.tmp, 'model.bin');
    // The HEAD probe answers; the body never does.
    const fetchImpl = (_url, init) => (init?.method === 'HEAD'
      ? Promise.resolve({ ok: true, status: 200, headers: { get: () => null } })
      : new Promise(() => {}));
    let outcome = 'pending';
    downloadFile('http://x/model.bin', dest, { fetchImpl, expectedBytes: 10, connections: 1 })
      .then(() => { outcome = 'done'; }, (e) => { outcome = e.name; });
    for (let i = 0; i < 400 && !fs.existsSync(`${dest}.part`); i++) await pause(5);
    assert.ok(fs.existsSync(`${dest}.part`));
    h.app.emit('before-quit', {});
    for (let i = 0; i < 400 && outcome === 'pending'; i++) await pause(5);
    assert.strictEqual(outcome, 'DownloadAbortedError');
    assert.ok(!fs.existsSync(`${dest}.part`));
  });

  test('app-config:set refuses to save when the file could not be read, even if it frees up before the write', async (t) => {
    const stored = JSON.stringify({ shortcut: 'Ctrl+Alt+Q' });
    const h = await loadMain({ t, files: { 'app-config.json': stored } });
    const original = fs.readFileSync;
    cleanups.push(() => { fs.readFileSync = original; });
    let locked = READS_BEFORE_UNREADABLE;
    fs.readFileSync = (p, ...rest) => {
      if (String(p).endsWith(`${path.sep}app-config.json`) && locked-- > 0) {
        throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
      }
      return original(p, ...rest);
    };
    const res = await h.invoke('app-config:set', { micIdleReleaseMs: 60000 });
    fs.readFileSync = original;
    assert.strictEqual(res.success, false);
    assert.strictEqual(fs.readFileSync(path.join(h.userData, 'app-config.json'), 'utf8'), stored);
  });
});

describe('XB-1 — the prefetch waits for the renderer to say what it can run', () => {
  const GPU = { engine: 'webgpu', modelId: 'webgpu-parakeet-0.6b' };
  const gpuMain = async (t, argv) => {
    const h = await loadMain({ t, argv });
    h.engine().state = GPU;
    h.failures = [];
    h.engine().noteDownloadFailed = (f) => h.failures.push(f);
    return h;
  };
  const prefetched = (h) => h.logged(/prefetching the GPU model/);
  const until = async (pred) => { for (let i = 0; i < 400 && !pred(); i++) await pause(5); };

  for (const [name, report] of [
    ['fp32', { backend: 'webgpu-hybrid', encoderQuant: 'fp32' }],
    ['wasm', { backend: 'wasm', encoderQuant: 'fp32' }],
    ['nothing usable', null],
  ]) {
    test(`${name}: no fp16 prefetch`, async (t) => {
      const h = await gpuMain(t);
      assert.ok(!prefetched(h), 'nothing is known at startup');
      await h.invoke('webgpu:backend', report);
      assert.ok(!prefetched(h));
    });
  }

  test('fp16 starts it once, and a failure reaches the record (EN-05)', async (t) => {
    const h = await gpuMain(t);
    cleanups.push(() => h.app.emit('before-quit'));
    await h.invoke('webgpu:backend', { backend: 'webgpu-hybrid', encoderQuant: 'fp16' });
    await until(() => h.failures.length > 0);
    await h.invoke('webgpu:backend', { backend: 'webgpu-hybrid', encoderQuant: 'fp16' });
    assert.strictEqual(h.logs.filter((l) => /prefetching the GPU model/.test(l)).length, 1);
    assert.strictEqual(h.failures[0].modelId, GPU.modelId);
  });

  test('--no-model-store: nothing would read the file, so none is fetched', async (t) => {
    const h = await gpuMain(t, ['--no-model-store']);
    await h.invoke('webgpu:backend', { backend: 'webgpu-hybrid', encoderQuant: 'fp16' });
    assert.ok(!prefetched(h));
  });
});

describe('C — main prunes only after a load from its store', () => {
  test('a hub load removes nothing; a disk load removes the other variant, never fp16', async (t) => {
    const h = await loadMain({ t });
    const { MANIFEST, modelDir } = require('../app/main/model-store');
    const dir = modelDir({ fallbackDir: h.userData });
    fs.mkdirSync(dir, { recursive: true });
    // Sparse files at the manifest's exact sizes.
    for (const f of [...MANIFEST.fp32, ...MANIFEST.fp16]) {
      fs.writeFileSync(path.join(dir, f.name), '');
      fs.truncateSync(path.join(dir, f.name), f.bytes);
    }
    const fp16 = path.join(dir, 'encoder-model.fp16.onnx');
    const fp32 = path.join(dir, 'encoder-model.onnx');
    await h.invoke('webgpu:model-loaded', { variant: 'fp16', source: 'hub' });
    assert.ok(fs.existsSync(fp32));
    await h.invoke('webgpu:model-loaded', { variant: 'fp32', source: 'disk' });
    assert.ok(fs.existsSync(fp16));
    await h.invoke('webgpu:model-loaded', { variant: 'fp16', source: 'disk' });
    assert.ok(!fs.existsSync(fp32));
    assert.ok(fs.existsSync(fp16));
  });
});

describe('C — the failed status has an off switch', () => {
  test('on by default; --no-failed-state turns it off', async (t) => {
    assert.strictEqual((await loadMain({ t })).engine().failedStateEnabled, true);
  });
  test('--no-failed-state', async (t) => {
    assert.strictEqual((await loadMain({ t, argv: ['--no-failed-state'] })).engine().failedStateEnabled, false);
  });
});

describe('UX-05 / MP-06 — a hotkey that could not be registered is said out loud', () => {
  test('tray and popup say so until it registers', async (t) => {
    let free = false;
    const h = await loadMain({ t, register: () => free });
    assert.match(h.tooltip(), /not working/);
    assert.doesNotMatch(h.tooltip(), /Ready/);
    assert.deepStrictEqual(await h.invoke('hotkey:get-status'), { label: 'Ctrl+Alt+Z', registered: false });
    free = true;
    h.powerMonitor.emit('resume');
    await flush();
    assert.match(h.tooltip(), /Ready \(Ctrl\+Alt\+Z\)/);
    assert.strictEqual((await h.invoke('hotkey:get-status')).registered, true);
  });
});

describe('UX-01 — main never overwrites the capture window\'s baseline with Ready', () => {
  test('a rebuild or a late load shows the baseline the renderer last sent', async (t) => {
    const h = await loadMain({ t, boot: false });
    await h.invoke('tray:update-state', 'loading', undefined, true);
    await h.finishLoad();
    assert.match(h.tooltip(), /Loading GPU model/);
  });

  test('a recording-unavailable error carries its reason', async (t) => {
    const h = await loadMain({ t });
    await h.crash('clean-exit');
    assert.match(h.tooltip(), /Recording unavailable/);
  });
});

describe('MP-05 — a press the capture window never confirms is not lost in silence', () => {
  const idOf = (h, n = -1) => h.sent('global-shortcut-toggle').at(n)[1];
  const ack = (h, id) => h.invoke('capture:toggle-received', id);
  const UNCONFIRMED = /Hotkey press not confirmed/;

  test('no receipt: tray and log say so, and nothing is resent, rebuilt or relaunched', async (t) => {
    const h = await loadMain({ t });
    await h.press();
    await h.tick(10_000);
    assert.match(h.tooltip(), UNCONFIRMED);
    assert.ok(h.logged(/not confirmed/i));
    await h.tick(10 * 60_000);
    assert.strictEqual(h.sent('global-shortcut-toggle').length, 1);
    assert.strictEqual(h.captures().length, 1);
    assert.strictEqual(h.capture().webContents.forced, 0);
    assert.deepStrictEqual([h.relaunches, h.quits, h.exits.length], [0, 0, 0]);
  });

  test('a confirmed press changes nothing', async (t) => {
    const h = await loadMain({ t });
    await h.press();
    await ack(h, idOf(h));
    await h.tick(60_000);
    assert.match(h.tooltip(), /Ready/);
    assert.ok(!h.logged(/not confirmed/i));
  });

  test('confirming an earlier press does not cover a later one', async (t) => {
    const h = await loadMain({ t });
    await h.press();
    const first = idOf(h);
    await h.press();
    assert.notStrictEqual(idOf(h), first);
    await ack(h, first);
    await h.tick(10_000);
    assert.match(h.tooltip(), UNCONFIRMED);
  });

  test('a late receipt takes the warning down and is logged', async (t) => {
    const h = await loadMain({ t });
    await h.press();
    await h.tick(10_000);
    await ack(h, idOf(h));
    assert.match(h.tooltip(), /Ready/);
    assert.ok(h.logged(/confirmed late/i));
  });

  // The window skips a push that matches its last one, so an idle state painted
  // here over busy work would stay.
  test('a late receipt puts back what the warning covered, not the idle state', async (t) => {
    const h = await loadMain({ t });
    await h.invoke('tray:update-state', 'processing', 'Still working: press again when it is done');
    await h.press();
    await h.tick(10_000);
    await ack(h, idOf(h));
    assert.match(h.tooltip(), /Still working/);
  });

  test('a second overdue press does not make the warning cover itself', async (t) => {
    const h = await loadMain({ t });
    await h.invoke('tray:update-state', 'recording');
    await h.press();
    const first = idOf(h);
    await h.tick(10_000);
    await h.press();
    const second = idOf(h);
    assert.notStrictEqual(second, first);
    await h.tick(10_000);
    await ack(h, first);
    await ack(h, second);
    assert.match(h.tooltip(), /Recording\.\.\./);
  });

  test('a late receipt does not paint over what the capture window has said since', async (t) => {
    const h = await loadMain({ t });
    await h.press();
    await h.tick(10_000);
    await h.invoke('tray:update-state', 'recording');
    await ack(h, idOf(h));
    assert.match(h.tooltip(), /Recording\.\.\./);
  });

  test('a window lost meanwhile keeps its own message', async (t) => {
    const h = await loadMain({ t });
    await h.press();
    await h.crash();
    await h.tick(10_000);
    assert.doesNotMatch(h.tooltip(), UNCONFIRMED);
  });
});

describe('TODO 12 — main-process off switches', () => {
  const ARG = /^--mvp-switches-off=/;
  const forwarded = (win) => win.opts.webPreferences.additionalArguments.find((a) => ARG.test(a));
  const startupLines = (h) => h.logs.filter((l) => /Automatic behaviour switches/.test(l));
  const setEnv = (name) => { process.env[name] = '1'; cleanups.push(() => { delete process.env[name]; }); };

  test('defaults: logged once as all on, nothing forwarded', async (t) => {
    const h = await loadMain({ t });
    await h.press();
    assert.deepStrictEqual(startupLines(h), ['Automatic behaviour switches: all on']);
    assert.strictEqual(forwarded(h.capture()), undefined);
  });

  test('a renderer switch is logged once and reaches both windows before they load', async (t) => {
    const h = await loadMain({ t, argv: ['--no-mic-salvage'] });
    h.powerMonitor.emit('resume');
    await flush();
    assert.deepStrictEqual(startupLines(h), ['Automatic behaviour switches: OFF: micSalvage']);
    assert.strictEqual(forwarded(h.capture()), '--mvp-switches-off=micSalvage');
    h.app.emit('second-instance', {}, []); // opens the popup
    await flush();
    assert.ok(h.windows.some((w) => w.opts.width === 380));
    for (const win of h.windows) assert.strictEqual(forwarded(win), '--mvp-switches-off=micSalvage');
  });

  test('an env var reaches the renderer too', async (t) => {
    setEnv('MVP_NO_MODEL_PRUNE');
    const h = await loadMain({ t });
    assert.strictEqual(forwarded(h.capture()), '--mvp-switches-off=modelPrune');
  });

  test('--no-automatic turns all of them off, the three older ones included', async (t) => {
    const h = await loadMain({ t, argv: ['--no-automatic'] });
    const names = Object.keys(require('../app/main/switches').SWITCHES);
    assert.strictEqual(forwarded(h.capture()), `--mvp-switches-off=${names.join(',')}`);
    assert.strictEqual(h.engine().failedStateEnabled, false);
    await h.crash();
    assert.strictEqual(h.captures().length, 1, 'no capture recovery');
    h.app.emit('before-quit', {});
    await h.tick(60_000);
    assert.deepStrictEqual(h.exits, [], 'no quit watchdog');
  });

  const quitWith = async (t, argv) => {
    const h = await loadMain({ t, argv });
    const { trackChild } = require('../app/main/child-registry');
    const downloader = require('../app/main/model-downloader');
    const seen = { killed: 0, aborted: 0 };
    trackChild(Object.assign(new EventEmitter(), { pid: 1, kill: () => { seen.killed++; return true; } }));
    // main holds its own reference, so the abort is observed through its signal.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'd-quit-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const pending = downloader.downloadFile('u', path.join(dir, 'a.bin'), {
      fetchImpl: async (_u, init) => (init.method === 'HEAD'
        ? { ok: true, status: 200, headers: new Map([['content-length', '8']]) }
        : new Promise(() => { init.signal.addEventListener('abort', () => {}); })),
    });
    pending.catch(() => { seen.aborted++; });
    const part = path.join(dir, 'a.bin.part');
    for (let i = 0; i < 400 && !fs.existsSync(part); i++) await pause(5);
    assert.ok(fs.existsSync(part), 'the download is under way');
    h.app.emit('before-quit', {});
    await pause(100);
    const result = { ...seen, part: fs.existsSync(part) };
    downloader.abortAllDownloads('test cleanup');
    return result;
  };

  test('quit: children are ended and downloads aborted by default', async (t) => {
    assert.deepStrictEqual(await quitWith(t, []), { killed: 1, aborted: 1, part: false });
  });

  test('--no-quit-kill-children leaves the children, downloads still abort', async (t) => {
    assert.deepStrictEqual(await quitWith(t, ['--no-quit-kill-children']), { killed: 0, aborted: 1, part: false });
  });

  test('--no-quit-abort-downloads leaves the download and its .part', async (t) => {
    assert.deepStrictEqual(await quitWith(t, ['--no-quit-abort-downloads']), { killed: 1, aborted: 0, part: true });
  });

  test('--no-press-warning: the press is sent, an unconfirmed one says nothing', async (t) => {
    const h = await loadMain({ t, argv: ['--no-press-warning'] });
    await h.press();
    await h.tick(10_000);
    assert.strictEqual(h.sent('global-shortcut-toggle').length, 1);
    assert.match(h.tooltip(), /Ready/);
    assert.ok(!h.logged(/not confirmed/i));
  });

  test('--no-model-prune: main deletes no model file', async (t) => {
    const h = await loadMain({ t, argv: ['--no-model-prune'] });
    const { MANIFEST, modelDir } = require('../app/main/model-store');
    const dir = modelDir({ fallbackDir: h.userData });
    fs.mkdirSync(dir, { recursive: true });
    const files = [...MANIFEST.fp32, ...MANIFEST.fp16];
    for (const f of files) {
      fs.writeFileSync(path.join(dir, f.name), '');
      fs.truncateSync(path.join(dir, f.name), f.bytes);
    }
    await h.invoke('webgpu:model-loaded', { variant: 'fp16', source: 'disk' });
    for (const f of files) assert.ok(fs.existsSync(path.join(dir, f.name)), f.name);
  });
});

describe('WP4 - the model channels through the real main', () => {
  const shipped = require('../app/stt/model-registry');
  const v2 = shipped.list().find((r) => r.engine === 'webgpu' && r.legacyNames);
  const plant = (dir, variant) => {
    fs.mkdirSync(dir, { recursive: true });
    for (const f of shipped.filesFor(v2.id, variant)) {
      const p = path.join(dir, f.store);
      fs.writeFileSync(p, '');
      fs.truncateSync(p, f.bytes);
    }
  };

  test('the four model channels and model:ensure are registered, and the catalog answers {success, data}', async (t) => {
    const h = await loadMain({ t });
    for (const c of ['model:catalog', 'model:install', 'model:cancel', 'model:remove', 'model:ensure']) {
      assert.ok(h.handlers.has(c), c);
    }
    const r = await h.invoke('model:catalog');
    assert.strictEqual(r.success, true);
    assert.ok(r.data.models.some((e) => e.bundled && e.state === 'installed'));
    assert.strictEqual((await h.invoke('model:install', 'no-such-model')).success, false);
    assert.strictEqual(h.fetches, 0);
  });

  test('first launch with the v2 files in place: adopted as records, catalog says installed, no fetch, no prefetch', async (t) => {
    const h = await loadMain({ t, state: { engine: 'webgpu', modelId: v2.id }, setup: ({ modelsDir }) => plant(modelsDir, 'fp16') });
    const rec = JSON.parse(fs.readFileSync(path.join(h.modelsDir, 'installed.json'), 'utf8')).records[`${v2.id}/fp16`];
    assert.strictEqual(rec.adopted, true);
    const cat = (await h.invoke('model:catalog')).data;
    assert.strictEqual(cat.models.find((e) => e.id === v2.id).state, 'installed');
    await h.invoke('webgpu:backend', { backend: 'webgpu-hybrid', encoderQuant: 'fp16' });
    assert.ok(!h.logged(/prefetching the GPU model/));
    assert.strictEqual(h.fetches, 0);
  });

  test('model:ensure with the files present makes no network call and returns the URL map', async (t) => {
    const h = await loadMain({ t, setup: ({ modelsDir }) => plant(modelsDir, 'fp16') });
    cleanups.push(() => h.app.emit('before-quit')); // closes the loopback server this starts
    const r = await h.invoke('model:ensure', 'fp16', v2.id);
    assert.strictEqual(r.success, true);
    assert.ok(r.urls.encoderUrl && r.filenames.encoder);
    assert.ok(h.logged(/already on disk/));
    assert.strictEqual((await h.invoke('model:ensure', 'fp16')).success, true);
    assert.strictEqual(h.fetches, 0);
  });

  test('model:ensure refuses an unknown model without touching the network', async (t) => {
    const h = await loadMain({ t });
    assert.strictEqual((await h.invoke('model:ensure', 'fp16', 'webgpu-no-such')).success, false);
    assert.strictEqual(h.fetches, 0);
  });

  test('the launch check marks a selected model that is not installed; it does not switch or fetch', async (t) => {
    const other = shipped.list().find((r) => r.engine === 'webgpu' && r.status === 'unproven' && r.id !== v2.id);
    const h = await loadMain({ t, state: { engine: 'webgpu', modelId: other.id } });
    const e = (await h.invoke('model:catalog')).data.models.find((x) => x.id === other.id);
    assert.strictEqual(e.state, 'missing');
    assert.strictEqual(h.engine().state.modelId, other.id);
    await h.invoke('webgpu:backend', { backend: 'webgpu-hybrid', encoderQuant: 'fp16' });
    assert.ok(!h.logged(/prefetching the GPU model/), 'a never-installed model is not fetched at launch');
    assert.strictEqual(h.fetches, 0);
  });

  test('a successful GPU load records lastUsedAt for that model', async (t) => {
    const h = await loadMain({ t, state: { engine: 'webgpu', modelId: v2.id }, setup: ({ modelsDir }) => plant(modelsDir, 'fp16') });
    await h.invoke('webgpu:model-loaded', { variant: 'fp16', source: 'hub' });
    const rec = JSON.parse(fs.readFileSync(path.join(h.modelsDir, 'installed.json'), 'utf8')).records[`${v2.id}/fp16`];
    assert.ok(rec.lastUsedAt);
  });

  test('model:select and model:get-selection are registered; engine:switch-model is not', async (t) => {
    const h = await loadMain({ t });
    assert.ok(h.handlers.has('model:select'));
    assert.ok(h.handlers.has('model:get-selection'));
    assert.ok(!h.handlers.has('engine:switch-model'));
    const snap = await h.invoke('model:get-selection');
    assert.strictEqual(snap.active.modelId, h.engine().state.modelId);
    assert.deepStrictEqual(snap.jobs, {});
  });

  test('model:select refuses an unavailable row with its reason and changes nothing; the engine wrapper goes through the controller', async (t) => {
    const gone = shipped.list().find((r) => r.status === 'unavailable' && r.engine === 'local');
    const h = await loadMain({ t });
    const before = h.engine().state.modelId;
    const r = await h.invoke('model:select', gone.id);
    assert.deepStrictEqual([r.accepted, r.code, r.reason], [false, 'model-unavailable', gone.statusReason]);
    assert.strictEqual(h.engine().state.modelId, before);
    assert.strictEqual(h.sent('model:selection').length, 0);
    const viaWrapper = await h.engine().switchModel(gone.id);
    assert.deepStrictEqual([viaWrapper.success, viaWrapper.code], [false, 'model-unavailable']);
    assert.strictEqual(h.fetches, 0);
  });

  test('a select of an installed bundled model is pushed to the windows as model:selection phases', async (t) => {
    const h = await loadMain({ t });
    const r = await h.invoke('model:select', 'local-fast');
    assert.strictEqual(r.accepted, true);
    await flush();
    const phases = h.sent('model:selection').map(([, m]) => (m.jobs['local-fast'] || {}).phase).filter(Boolean);
    assert.strictEqual(phases[0], 'idle');
    assert.ok(phases.includes('loading'), 'it went through the load proof');
    assert.ok(phases[phases.length - 1] === 'ready' || phases[phases.length - 1] === 'failed', phases.join(','));
  });

  test('the pushes go to the open windows', async (t) => {
    const h = await loadMain({ t, setup: ({ modelsDir }) => plant(modelsDir, 'fp16') });
    cleanups.push(() => h.app.emit('before-quit'));
    await h.invoke('model:ensure', 'fp16', v2.id);
    await flush();
    assert.ok(h.sent('model:catalog-changed').length > 0);
  });
});
