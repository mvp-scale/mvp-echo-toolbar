/**
 * The live-transcribe shortcut (Ctrl+Alt+X) through the REAL main-simple.js on a
 * fake Electron, and the pure lifecycle helpers behind it. The promise: it goes
 * through the same registration / failure / receipt path as Ctrl+Alt+Z and never
 * disturbs it or `hotkey:get-status`.
 */
const { test, describe, afterEach } = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { loggerStub } = require('../testkit/electron-stub');

const { sameAccelerator, liveShortcutPlan, sanitizeAppConfig, LIVE_SAME_AS_DICTATE } = require('../app/main/lifecycle');

const MAIN = require.resolve('../app/main/main-simple.js');
const DICTATE = 'CommandOrControl+Alt+Z';
const LIVE = 'CommandOrControl+Alt+X';
const flush = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); };
const cleanups = [];
afterEach(() => { while (cleanups.length) cleanups.pop()(); });

function stubModule(request, exports) {
  const id = require.resolve(request);
  require.cache[id] = { id, filename: id, loaded: true, exports };
}

/** @param {{t, files?: object, register?: (accel) => boolean, boot?: boolean}} o */
async function loadMain({ t, files = {}, register, boot = true } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'live-sc-'));
  const userData = path.join(root, 'userData');
  const tmp = path.join(root, 'tmp');
  fs.mkdirSync(userData); fs.mkdirSync(tmp);
  const env = { TMPDIR: process.env.TMPDIR, TEMP: process.env.TEMP, TMP: process.env.TMP, LOCALAPPDATA: process.env.LOCALAPPDATA };
  process.env.TMPDIR = tmp; process.env.TEMP = tmp; process.env.TMP = tmp; // os.tmpdir() reads TEMP/TMP on Windows
  delete process.env.LOCALAPPDATA;
  fs.writeFileSync(path.join(userData, 'welcome-config.json'), JSON.stringify({ dismissedVersion: '9.9.9' }));
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(userData, name), text);

  const h = { windows: [], handlers: new Map(), shortcuts: new Map(), logs: [], tray: null, free: register || (() => true) };
  class WebContents extends EventEmitter {
    constructor() { super(); this.sent = []; this.loading = true; }
    send(channel, ...args) { this.sent.push([channel, ...args]); }
    isLoading() { return this.loading; }
    setWindowOpenHandler() {}
    openDevTools() {}
  }
  class BrowserWindow extends EventEmitter {
    constructor(opts) { super(); this.opts = opts; this.webContents = new WebContents(); this.destroyed = false; this.visible = false; this.shownInactive = 0; h.windows.push(this); }
    loadFile() {} loadURL() {}
    isDestroyed() { return this.destroyed; }
    destroy() { if (!this.destroyed) { this.destroyed = true; this.emit('closed'); } }
    close() { this.destroy(); }
    show() { this.visible = true; }
    showInactive() { this.visible = true; this.shownInactive++; }
    hide() { this.visible = false; }
    focus() {}
    isVisible() { return this.visible; }
    getBounds() { return { x: 0, y: 0, width: 380, height: 300 }; }
    setPosition() {} setBounds() {} setAlwaysOnTop() {}
  }
  class Tray {
    constructor() { this.tooltips = []; this.menu = []; h.tray = this; }
    setToolTip(s) { this.tooltips.push(s); }
    setImage() {} on() {}
    setContextMenu(m) { this.menu = m; }
    getBounds() { return { x: 0, y: 1000, width: 20, height: 20 }; }
    destroy() {}
  }
  const app = Object.assign(new EventEmitter(), {
    getPath: (n) => (n === 'userData' ? userData : tmp),
    getVersion: () => '9.9.9', isPackaged: true,
    requestSingleInstanceLock: () => true,
    quit() {}, exit() {}, relaunch() {},
    whenReady: () => Promise.resolve(),
    commandLine: { appendSwitch() {} },
  });
  const powerMonitor = new EventEmitter();
  const electron = {
    app, BrowserWindow, Tray, powerMonitor,
    globalShortcut: {
      register: (accel, fn) => { const ok = h.free(accel); if (ok) h.shortcuts.set(accel, fn); return ok; },
      isRegistered: (accel) => h.shortcuts.has(accel),
      unregisterAll: () => h.shortcuts.clear(),
    },
    Menu: { buildFromTemplate: (x) => x },
    nativeImage: { createFromPath: () => ({}) },
    ipcMain: { handle: (c, fn) => h.handlers.set(c, fn) },
    screen: { getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1040 } }), getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1040 } }) },
    session: { defaultSession: { setPermissionRequestHandler() {}, webRequest: { onHeadersReceived() {} } } },
    clipboard: { writeText(s) { h.clip = s; }, readText: () => h.clip || '' },
    net: { fetch: async () => { throw new Error('no network in tests'); } },
  };
  class EngineManager {
    constructor() { this.state = { engine: 'local', modelId: 'local-fast' }; }
    setupIPC() {} setStateBroadcaster() {}
    async initializeAndSignalReady() { return { adapter: 'local-sidecar' }; }
    abortInitialization() {} reportDownloadProgress() {} noteRendererLost() {}
    getLastTranscription() { return { text: '' }; }
    async processPcm() { return { success: true, text: '', processingTime: 0 }; }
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
    fs.rmSync(root, { recursive: true, force: true });
  });

  require(MAIN);
  await flush();
  const capture = () => h.windows.filter((w) => w.opts.width === 1).at(-1);
  Object.assign(h, {
    app, powerMonitor, capture,
    panel: () => h.windows.filter((w) => w.opts.title === 'MVP-Echo live typing').at(-1),
    panelView: () => h.panel().webContents.sent.filter(([c]) => c === 'live-panel:state').at(-1)[1],
    tooltip: () => h.tray.tooltips.at(-1),
    invoke: (channel, ...args) => h.handlers.get(channel)({}, ...args),
    sent: (channel) => capture().webContents.sent.filter(([c]) => c === channel),
    logged: (re) => h.logs.some((l) => re.test(l)),
    finishLoad: async () => { capture().webContents.loading = false; capture().webContents.emit('did-finish-load'); await flush(); },
    press: async (accel) => { h.shortcuts.get(accel)(); t.mock.timers.tick(600); await flush(); },
  });
  if (boot) await h.finishLoad();
  return h;
}

describe('lifecycle helpers', () => {
  test('sameAccelerator ignores case, order and the CmdOrCtrl spellings, and nothing else', () => {
    assert.ok(sameAccelerator('CommandOrControl+Alt+Z', 'ctrl+alt+z'));
    assert.ok(sameAccelerator('CmdOrCtrl+Alt+Shift+Z', 'Alt+Shift+Control+z'));
    assert.ok(!sameAccelerator(DICTATE, LIVE), 'X is a different key from Z');
    assert.ok(!sameAccelerator(DICTATE, 'CommandOrControl+Alt+X'));
    assert.ok(!sameAccelerator(DICTATE, undefined));
    assert.ok(!sameAccelerator('', ''));
  });

  test('liveShortcutPlan: configured, default, and the same-as-dictation skip', () => {
    assert.deepStrictEqual(liveShortcutPlan({ liveShortcut: 'Ctrl+Alt+Y' }, DICTATE, LIVE), { wanted: 'Ctrl+Alt+Y', fallback: LIVE, skip: null });
    assert.deepStrictEqual(liveShortcutPlan({}, DICTATE, LIVE), { wanted: LIVE, fallback: LIVE, skip: null });
    assert.deepStrictEqual(liveShortcutPlan({ liveShortcut: '' }, DICTATE, LIVE).wanted, LIVE);
    const same = liveShortcutPlan({ liveShortcut: 'ctrl+alt+z' }, DICTATE, LIVE);
    assert.strictEqual(same.skip, LIVE_SAME_AS_DICTATE);
    assert.match(same.skip, /same as the dictation hotkey/);
  });

  test('liveShortcut in app-config follows the shortcut rule: unusable values fall back to the default', () => {
    const defaults = { shortcut: DICTATE, liveShortcut: LIVE };
    for (const bad of [null, 42, '', '   ']) {
      const { config, invalid } = sanitizeAppConfig({ liveShortcut: bad }, defaults);
      assert.deepStrictEqual([config.liveShortcut, invalid], [LIVE, ['liveShortcut']]);
    }
    assert.strictEqual(sanitizeAppConfig({ liveShortcut: 'Ctrl+Alt+Y' }, defaults).config.liveShortcut, 'Ctrl+Alt+Y');
  });
});

describe('liveAbortOnInput', () => {
  test('defaults to false (a click or key never pauses typing); a boolean is kept; junk falls back to false', () => {
    const defaults = { shortcut: DICTATE, liveShortcut: LIVE };
    assert.strictEqual(sanitizeAppConfig({}, defaults).config.liveAbortOnInput, false);
    assert.strictEqual(sanitizeAppConfig({ liveAbortOnInput: true }, defaults).config.liveAbortOnInput, true);
    const bad = sanitizeAppConfig({ liveAbortOnInput: 'yes' }, defaults);
    assert.deepStrictEqual([bad.config.liveAbortOnInput, bad.invalid.includes('liveAbortOnInput')], [false, true]);
  });
});

describe('both keys, registered through the same path', () => {
  test('both are registered by default; the tray and hotkey:get-status are exactly as before', async (t) => {
    const h = await loadMain({ t });
    assert.ok(h.shortcuts.has(DICTATE) && h.shortcuts.has(LIVE));
    assert.match(h.tooltip(), /Ready \(Ctrl\+Alt\+Z\)/);
    assert.doesNotMatch(h.tooltip(), /live/i);
    assert.deepStrictEqual(await h.invoke('hotkey:get-status'), { label: 'Ctrl+Alt+Z', registered: true });
    assert.deepStrictEqual(await h.invoke('hotkey:get-live-status'), { label: 'Ctrl+Alt+X', registered: true, reason: null });
    assert.ok(h.logged(/Global shortcut Ctrl\+Alt\+Z registered successfully/), 'the dictate line is unchanged');
    assert.ok(h.logged(/Global live shortcut Ctrl\+Alt\+X registered successfully/));
  });

  test('a configured live key is used', async (t) => {
    const h = await loadMain({ t, files: { 'app-config.json': JSON.stringify({ liveShortcut: 'CommandOrControl+Alt+Y' }) } });
    assert.ok(h.shortcuts.has('CommandOrControl+Alt+Y') && !h.shortcuts.has(LIVE));
    assert.strictEqual((await h.invoke('hotkey:get-live-status')).label, 'Ctrl+Alt+Y');
  });

  test('an old config with no liveShortcut gets the default', async (t) => {
    const h = await loadMain({ t, files: { 'app-config.json': JSON.stringify({ shortcut: DICTATE }) } });
    assert.ok(h.shortcuts.has(LIVE));
  });

  test('liveShortcut equal to the dictation key: not registered, and the status says why', async (t) => {
    const h = await loadMain({ t, files: { 'app-config.json': JSON.stringify({ liveShortcut: 'ctrl+alt+z' }) } });
    assert.ok(h.shortcuts.has(DICTATE));
    assert.strictEqual(h.shortcuts.size, 1, 'only the dictation key');
    const s = await h.invoke('hotkey:get-live-status');
    assert.deepStrictEqual([s.registered, s.reason], [false, 'Off: same as the dictation hotkey']);
    assert.doesNotMatch(h.tooltip(), /live hotkey/, 'a deliberate off is not a failure');
    assert.deepStrictEqual(await h.invoke('hotkey:get-status'), { label: 'Ctrl+Alt+Z', registered: true });
    h.powerMonitor.emit('resume'); await flush();
    assert.strictEqual(h.shortcuts.size, 1, 'a health check does not register it either');
  });

  test('a malformed live key falls back to the default instead of ending startup', async (t) => {
    const h = await loadMain({
      t,
      files: { 'app-config.json': JSON.stringify({ liveShortcut: 'Foo+Bar' }) },
      register: (a) => { if (a === 'Foo+Bar') throw new TypeError('conversion failure'); return true; },
    });
    assert.ok(h.shortcuts.has(LIVE) && h.shortcuts.has(DICTATE));
    assert.ok(h.logged(/Configured live shortcut "Foo\+Bar" cannot be registered/));
  });
});

describe('a taken live key is reported like a taken Ctrl+Alt+Z, and disturbs nothing', () => {
  test('tray stays Ready for dictation with a live suffix; get-status unchanged; get-live-status says no', async (t) => {
    const h = await loadMain({ t, register: (a) => a !== LIVE });
    assert.ok(h.shortcuts.has(DICTATE) && !h.shortcuts.has(LIVE));
    assert.match(h.tooltip(), /^MVP-Echo - Ready \(Ctrl\+Alt\+Z\) · live hotkey Ctrl\+Alt\+X not working$/);
    assert.deepStrictEqual(await h.invoke('hotkey:get-status'), { label: 'Ctrl+Alt+Z', registered: true });
    const s = await h.invoke('hotkey:get-live-status');
    assert.deepStrictEqual([s.label, s.registered], ['Ctrl+Alt+X', false]);
    assert.ok(s.reason);
    assert.ok(h.logged(/Global live shortcut Ctrl\+Alt\+X registration failed - another application may be using it/));
    await h.press(DICTATE);
    assert.strictEqual(h.sent('global-shortcut-toggle').length, 1, 'dictation still works');
  });

  test('resume re-registers it once it is free, and the suffix goes', async (t) => {
    let taken = true;
    const h = await loadMain({ t, register: (a) => !(taken && a === LIVE) });
    assert.match(h.tooltip(), /live hotkey/);
    taken = false;
    h.powerMonitor.emit('resume'); await flush();
    assert.ok(h.shortcuts.has(LIVE));
    assert.doesNotMatch(h.tooltip(), /live hotkey/);
    assert.ok(h.logged(/Global live shortcut Ctrl\+Alt\+X registered \(resume\)/));
    assert.strictEqual((await h.invoke('hotkey:get-live-status')).registered, true);
  });

  test('a live key lost while asleep is re-registered on unlock; a still-taken one is logged, not thrown', async (t) => {
    const h = await loadMain({ t });
    h.shortcuts.delete(LIVE);
    h.powerMonitor.emit('unlock-screen'); await flush();
    assert.ok(h.shortcuts.has(LIVE));
    h.shortcuts.delete(LIVE);
    h.free = (a) => a !== LIVE;
    h.powerMonitor.emit('unlock-screen'); await flush();
    assert.ok(h.logged(/Global live shortcut Ctrl\+Alt\+X still unavailable \(unlock-screen\)/));
  });

  test('the dictation key taken: it is reported as before, and the live key still works', async (t) => {
    const h = await loadMain({ t, register: (a) => a !== DICTATE });
    assert.deepStrictEqual(await h.invoke('hotkey:get-status'), { label: 'Ctrl+Alt+Z', registered: false });
    assert.match(h.tooltip(), /Hotkey Ctrl\+Alt\+Z not working/);
    assert.strictEqual((await h.invoke('hotkey:get-live-status')).registered, true);
    await h.press(LIVE);
    assert.strictEqual(h.sent('live-shortcut-toggle').length, 1);
  });
});

describe('presses', () => {
  test('a live press sends live-shortcut-toggle with an id, and never the dictation channel', async (t) => {
    const h = await loadMain({ t });
    await h.press(LIVE);
    const sent = h.sent('live-shortcut-toggle');
    assert.strictEqual(sent.length, 1);
    assert.strictEqual(typeof sent[0][1], 'number');
    assert.strictEqual(h.sent('global-shortcut-toggle').length, 0);
    assert.ok(h.logged(/Global live Ctrl\+Alt\+X detected - sending to hidden window/));
  });

  test('a dictation press sends only the dictation channel', async (t) => {
    const h = await loadMain({ t });
    await h.press(DICTATE);
    assert.strictEqual(h.sent('global-shortcut-toggle').length, 1);
    assert.strictEqual(h.sent('live-shortcut-toggle').length, 0);
    assert.ok(h.logged(/^Global Ctrl\+Alt\+Z detected - sending to hidden window$/));
  });

  test('each key has its own guard: dictate keeps its 500 ms debounce, live ignores auto-repeat until the key was released', async (t) => {
    const h = await loadMain({ t });
    h.shortcuts.get(DICTATE)();
    h.shortcuts.get(LIVE)();
    h.shortcuts.get(LIVE)();
    h.shortcuts.get(DICTATE)();
    assert.strictEqual(h.sent('global-shortcut-toggle').length, 1);
    assert.strictEqual(h.sent('live-shortcut-toggle').length, 1);
    assert.ok(h.logged(/^Global shortcut ignored \(debounce active\)$/));
    assert.ok(h.logged(/^Global live shortcut ignored \(key still held, auto-repeat\)$/));
    t.mock.timers.tick(600);
    await flush(); // the release watcher reads the key state (unreadable on the Linux test box = treated as released)
    h.shortcuts.get(LIVE)();
    assert.strictEqual(h.sent('live-shortcut-toggle').length, 2);
  });

  test('one press always stops: with a live session open the key sends live-shortcut-stop (never another toggle), and releases the gate for the next press', async (t) => {
    const h = await loadMain({ t, files: { 'app-config.json': JSON.stringify({ liveTypingEnabled: false }) } });
    await h.press(LIVE);
    assert.strictEqual(h.sent('live-shortcut-toggle').length, 1);
    assert.strictEqual(h.sent('live-shortcut-stop').length, 0);
    await h.press(LIVE);
    assert.strictEqual(h.sent('live-shortcut-toggle').length, 1, 'no second toggle');
    assert.strictEqual(h.sent('live-shortcut-stop').length, 1, 'the second press stops');
    assert.ok(h.logged(/Global live Ctrl\+Alt\+X detected - stopping live/));
    assert.ok(!h.logged(/resuming live typing/), 'there is no resume path any more');
  });

  test('a live session whose typer is idle (renderer still open) is stopped by the press', async (t) => {
    const h = await loadMain({ t, files: { 'app-config.json': JSON.stringify({ liveTypingEnabled: false }) } });
    await h.invoke('live:update', { active: true, committed: '', tentative: '', seq: 0 });
    await flush(); h.panel().emit('ready-to-show'); await flush();
    await h.press(LIVE);
    assert.strictEqual(h.sent('live-shortcut-stop').length, 1);
    assert.strictEqual(h.sent('live-shortcut-toggle').length, 0, 'a stop, not a start');
    assert.strictEqual(h.panelView().icon, 'processing', 'the panel says so at once');
  });

  test('a stop works even when the capture window is not ready (no readiness check on the stop path)', async (t) => {
    const h = await loadMain({ t, files: { 'app-config.json': JSON.stringify({ liveTypingEnabled: false }) } });
    await h.press(LIVE);
    h.capture().webContents.loading = true; // pretend it is busy; stop must still be sent
    await h.press(LIVE);
    assert.strictEqual(h.sent('live-shortcut-stop').length, 1);
  });

  test('typing that cannot start (here: no input injection on this platform) ends the renderer session too', async (t) => {
    const h = await loadMain({ t });
    await h.press(LIVE);
    await flush();
    assert.strictEqual(h.sent('live-shortcut-toggle').length, 1);
    assert.strictEqual(h.sent('live-shortcut-stop').length, 1, 'never keeps listening with nothing typing');
    assert.ok(h.logged(/Live: typing cannot continue \(modifier-timeout\); ending the live session/));
  });

  test('a press before the engine is ready is ignored, like Ctrl+Alt+Z', async (t) => {
    const h = await loadMain({ t, boot: false });
    await h.press(LIVE);
    assert.strictEqual(h.sent('live-shortcut-toggle').length, 0);
    assert.ok(h.logged(/Global live Ctrl\+Alt\+X received before engine ready - ignoring/));
  });

  test('a live press the capture window does not acknowledge warns; the receipt clears it', async (t) => {
    const h = await loadMain({ t });
    await h.press(LIVE);
    const id = h.sent('live-shortcut-toggle')[0][1];
    t.mock.timers.tick(5000); await flush();
    assert.match(h.tooltip(), /Hotkey press not confirmed/);
    await h.invoke('capture:toggle-received', id);
    assert.match(h.tooltip(), /Ready/);
    assert.ok(h.logged(new RegExp(`Hotkey press ${id} confirmed late`)));
  });

  test('press ids are shared, so a dictation press and a live press never collide', async (t) => {
    const h = await loadMain({ t });
    await h.press(DICTATE);
    await h.press(LIVE);
    const a = h.sent('global-shortcut-toggle')[0][1];
    const b = h.sent('live-shortcut-toggle')[0][1];
    assert.notStrictEqual(a, b);
  });

  test('the tray menu offers live transcribe, and choosing it goes through the same gates', async (t) => {
    const h = await loadMain({ t });
    const item = h.tray.menu.find((m) => /live typing/i.test(m.label || ''));
    assert.ok(item);
    item.click();
    assert.strictEqual(h.sent('live-shortcut-toggle').length, 1);
  });
});

describe('live:update through the real main', () => {
  const v = (committed, seq, active = true) => ({ active, committed, tentative: '', seq });
  async function onPanel(t) {
    const h = await loadMain({ t, files: { 'app-config.json': JSON.stringify({ liveTypingEnabled: false }) } });
    await h.invoke('live:update', v('', 0)); await flush();
    h.panel().emit('ready-to-show'); await flush();
    return h;
  }

  test('a session shows the panel without focus, once, and builds no popup; no dictated text in the log', async (t) => {
    const h = await onPanel(t);
    assert.deepStrictEqual(await h.invoke('live:update', v('zebra', 1)), { success: true });
    await h.invoke('live:update', v('zebra quartz', 2)); await flush();
    assert.strictEqual(h.panel().shownInactive, 1);
    assert.strictEqual(h.panel().opts.focusable, false);
    assert.strictEqual(h.windows.length, 2, 'capture window and panel');
    assert.strictEqual(h.panelView().typed, 'zebra quartz');
    assert.strictEqual(h.panelView().stopKey, 'Ctrl+Alt+X');
    await h.invoke('live:update', v('zebra quartz', 3, false)); await flush();
    assert.strictEqual(h.panelView().icon, 'done');
    assert.ok(!h.logs.some((l) => /zebra|quartz/.test(l)));
  });

  test('the panel\'s Stop ends the session in the capture window', async (t) => {
    const h = await onPanel(t);
    const r = await h.handlers.get('live-panel:action')({ sender: h.panel().webContents }, { type: 'stop' });
    assert.deepStrictEqual(r, { success: true });
    assert.strictEqual(h.sent('live-shortcut-stop').length, 1);
  });

  test('losing the capture window ends the session on the panel too', async (t) => {
    const h = await onPanel(t);
    await h.invoke('live:update', v('kept', 1));
    h.capture().webContents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 5 });
    await flush();
    assert.strictEqual(h.panelView().icon, 'done');
  });

  test('with the setting off no window is built', async (t) => {
    const h = await loadMain({ t, files: { 'app-config.json': JSON.stringify({ livePreviewWindow: false }) } });
    await h.invoke('live:update', v('', 0)); await flush();
    assert.strictEqual(h.panel(), undefined);
  });
});
