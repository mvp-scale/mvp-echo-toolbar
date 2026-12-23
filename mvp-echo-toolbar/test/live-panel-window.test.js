/** live-panel-window.js on a fake Electron: when it shows, where it stays, what the page may ask. */
const { test, describe } = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const { createLivePanel } = require('../app/main/live-panel-window');

const flush = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)); };
const START = { active: true, committed: '', tentative: '', seq: 0 };
const say = (committed, seq = 1) => ({ active: true, committed, tentative: '', seq });
const END = { active: false, committed: 'one two', tentative: '', seq: 9 };
const TARGET = { hwnd: 'A', processName: 'notepad.exe', processPath: 'C:\\n\\notepad.exe', className: 'Notepad' };
const CHROME = { hwnd: 'B', processName: 'chrome.exe', className: 'Chrome_WidgetWin_1' };

function rig(t, { taskbar = null, stored = null, enabled = true, ready = async () => ({ ok: true }), noFocus } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const h = { windows: [], written: [], logs: [], stops: 0, copies: 0, retargets: [], enabled, cursor: { x: 0, y: 0 }, handlers: new Map(),
    area: { x: 0, y: 0, width: 1920, height: 1032 }, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, look: { active: true, paused: false, why: null, typed: 0, target: TARGET, front: null, keyHeld: false } };
  class BrowserWindow extends EventEmitter {
    constructor(opts) {
      super(); this.opts = opts; this.calls = []; this.visible = false; this.dead = false;
      this.rect = { x: opts.x, y: opts.y, width: opts.width, height: opts.height };
      this.webContents = Object.assign(new EventEmitter(), { sent: [], send: (c, v) => this.webContents.sent.push([c, v]) });
      h.windows.push(this);
    }
    setBounds(r) { this.calls.push(['setBounds', r]); this.rect = r; }
    getBounds() { throw new Error('getBounds must not be used'); }
    showInactive() { this.calls.push(['showInactive']); this.visible = true; }
    show() { throw new Error('show() takes the focus'); }
    focus() { throw new Error('focus() takes the focus'); }
    hide() { this.calls.push(['hide']); this.visible = false; }
    isVisible() { return this.visible; }
    isDestroyed() { return this.dead; }
    destroy() { this.dead = true; this.emit('closed'); }
    setAlwaysOnTop(...a) { this.calls.push(['top', ...a]); }
    setIgnoreMouseEvents() { this.ignores = true; }
    moveTop() { this.calls.push(['moveTop']); }
    getNativeWindowHandle() { const b = Buffer.alloc(8); b.writeBigUInt64LE(7n); return b; }
    loadFile() {}
  }
  const theme = Object.assign(new EventEmitter(), { shouldUseDarkColorsForSystemIntegratedUI: false });
  h.theme = theme;
  h.panel = createLivePanel({
    BrowserWindow, nativeTheme: theme,
    screen: {
      getPrimaryDisplay: () => ({ workArea: h.area, bounds: h.bounds }), getDisplayNearestPoint: () => ({ workArea: h.area, bounds: h.bounds }),
      getCursorScreenPoint: () => h.cursor, dipToScreenRect: (_w, r) => r, screenToDipRect: (_w, r) => r,
    },
    taskbar,
    typer: { look: async () => h.look, retarget: async (hwnd) => { h.retargets.push(hwnd); return { ok: true }; } },
    onStop: (session) => { h.stops++; h.stopped = session; }, onCopyAgain: () => { h.copies++; }, enabled: () => h.enabled,
    loadPage: () => {}, prepare: () => {}, waitReady: ready, preload: 'p', outlineFile: 'o',
    store: { read: () => stored, write: (r) => h.written.push(r) },
    icon: async () => 'data:image/png;base64,AA', isOwn: (fg) => fg.pid === 42, stopKey: () => 'Ctrl+Alt+X', noFocus, log: (s) => h.logs.push(s),
  });
  h.panel.register({ handle: (c, fn) => h.handlers.set(c, fn) });
  h.win = () => h.windows.filter((w) => w.opts.width !== undefined && !w.opts.transparent).at(-1);
  h.outline = () => h.windows.find((w) => w.opts.transparent);
  h.act = async (type) => { const r = await h.handlers.get('live-panel:action')({ sender: h.win().webContents }, { type }); await flush(); return r; };
  h.view = () => h.win().webContents.sent.filter(([c]) => c === 'live-panel:state').at(-1)[1];
  h.start = async () => { h.panel.update(START); await flush(); };
  h.tick = async (ms) => { t.mock.timers.tick(ms); await flush(); };
  h.dragBy = async (dx, dy) => { h.cursor = { x: 1300, y: 1010 }; await h.act('drag-start'); h.cursor = { x: 1300 + dx, y: 1010 + dy }; await h.act('drag-move'); await h.act('drag-end'); };
  return h;
}

describe('showing and leaving', () => {
  test('a start shows it by the clock, without focus, on top, and wakes its mouse input', async (t) => {
    const h = rig(t); await h.start();
    const w = h.win();
    assert.strictEqual(w.opts.focusable, false);
    assert.ok(w.visible);
    assert.deepStrictEqual(w.rect, { x: 1116, y: 1000, width: 420, height: 32 });
    assert.ok(w.calls.some((c) => c[0] === 'top' && c[2] === 'screen-saver'));
    const after = w.calls.slice(w.calls.findIndex((c) => c[0] === 'showInactive') + 1).filter((c) => c[0] === 'setBounds');
    assert.deepStrictEqual(after.map((c) => c[1].height), [33, 32]);
  });

  test('ten starts and stops: one window, never moved', async (t) => {
    const h = rig(t); await h.start(); await h.dragBy(-500, -400);
    const place = h.win().rect;
    for (let i = 0; i < 10; i++) {
      h.panel.stopRequested(); h.panel.update(END); h.panel.finished({}); await flush();
      if (i % 2) { await h.tick(4100); assert.ok(!h.win().visible); }
      await h.start();
      assert.ok(h.win().visible); assert.deepStrictEqual(h.win().rect, place);
    }
    assert.strictEqual(h.windows.filter((w) => !w.opts.transparent).length, 1);
    assert.strictEqual(h.written.length, 1, 'only the drag was saved');
  });

  test('a normal end leaves after 4 s, but not under the pointer', async (t) => {
    const h = rig(t); await h.start(); await h.act('hover-on');
    h.panel.update(END); h.panel.finished({}); await h.tick(9000);
    assert.ok(h.win().visible);
    await h.act('hover-off'); await h.tick(1600);
    assert.ok(!h.win().visible);
  });

  test('copied words stay until looked at; a pointer that was already there does not count; x closes', async (t) => {
    const h = rig(t); await h.start(); await h.act('hover-on');
    h.panel.update(END); h.panel.finished({ count: 2, ok: true }); await flush();
    await h.act('hover-off'); await h.tick(60000);
    assert.ok(h.win().visible);
    await h.act('hover-on'); await h.act('hover-off'); await h.tick(1600);
    assert.ok(!h.win().visible);
    await h.start(); h.panel.update(END); h.panel.finished({ count: 2, ok: false }); await flush();
    await h.act('copy-again'); assert.strictEqual(h.copies, 1);
    await h.act('hover-on'); await h.act('hover-off'); await h.tick(60000);
    assert.ok(h.win().visible, 'words that are nowhere else do not vanish by themselves');
    await h.act('close'); assert.ok(!h.win().visible);
  });

  test('setting off: nothing is built and typing follows the focus, for the whole session even if it is flipped', async (t) => {
    const h = rig(t, { enabled: false }); await h.start();
    assert.strictEqual(h.windows.length, 0); assert.strictEqual(h.panel.usable(), false);
    h.enabled = true; h.panel.settingChanged(); h.panel.update(say('one')); await flush();
    assert.strictEqual(h.windows.length, 0); assert.strictEqual(h.panel.usable(), false);
    h.panel.update(END); h.panel.finished({}); await flush(); await h.start();
    assert.ok(h.win().visible);
  });

  test('switched off during a session: waiting words stay held; the next session has no panel', async (t) => {
    const h = rig(t); await h.start();
    h.enabled = false; h.panel.settingChanged();
    assert.ok(h.win().visible); assert.strictEqual(h.panel.usable(), true, 'words are not let loose into the window in front');
    h.panel.update(END); h.panel.finished({}); await flush(); await h.start();
    assert.ok(!h.win().visible); assert.strictEqual(h.panel.usable(), false);
  });

  test('ended while the window was still being built: it does not pop up afterwards', async (t) => {
    let go; const h = rig(t, { ready: () => new Promise((r) => { go = r; }) });
    await h.start(); h.panel.update(END); h.panel.finished({}); await h.tick(4100);
    go({ ok: true }); await flush();
    assert.ok(!h.win().visible);
  });

  test('a window that cannot be built gives up: typing follows the focus instead of pausing unseen', async (t) => {
    const h = rig(t, { ready: async () => ({ ok: false, reason: 'timeout' }) }); await h.start();
    assert.strictEqual(h.panel.usable(), false);
  });
  test('a page crash is rebuilt once with the words; a second one ends the session with the words still held', async (t) => {
    const h = rig(t); await h.start(); h.panel.update(say('one two')); await flush();
    h.win().webContents.emit('render-process-gone', {}, { reason: 'crashed' }); await flush();
    assert.strictEqual(h.windows.length, 2); assert.ok(h.win().visible);
    assert.match(h.view().typed + h.view().rest, /one two/);
    h.win().webContents.emit('render-process-gone', {}, { reason: 'crashed' }); await flush();
    assert.strictEqual(h.windows.length, 2); assert.strictEqual(h.panel.usable(), true); assert.strictEqual(h.stops, 1);
  });

  test('it cannot be built and words already wait for another window: the session ends instead of letting them loose', async (t) => {
    let go; const h = rig(t, { ready: () => new Promise((r) => { go = r; }) }); await h.start();
    h.look = { ...h.look, paused: true, why: 'other-window', front: CHROME }; await h.tick(200);
    go({ ok: false, reason: 'timeout' }); await flush();
    assert.deepStrictEqual([h.panel.usable(), h.stops, h.stopped], [true, 1, 'live']);
  });

  test('the page dies and cannot be rebuilt: a live session ends, a recording goes on', async (t) => {
    let ok = true; const h = rig(t, { ready: async () => ({ ok, reason: 'x' }) }); await h.start();
    ok = false; h.win().webContents.emit('render-process-gone', {}, { reason: 'crashed' }); await flush();
    assert.deepStrictEqual([h.stops, h.stopped], [1, 'live']);
    ok = true; h.panel.update(END); h.panel.finished({}); await flush();
    h.panel.recordStarted(); await flush();
    for (let i = 0; i < 2; i++) { h.win().webContents.emit('render-process-gone', {}, { reason: 'crashed' }); await flush(); }
    assert.strictEqual(h.stops, 1);
  });

  test('a crash under the pointer does not leave it on screen for good', async (t) => {
    const h = rig(t); await h.start(); await h.act('hover-on');
    h.win().webContents.emit('render-process-gone', {}, { reason: 'crashed' }); await flush();
    h.panel.update(END); h.panel.finished({}); await h.tick(4100);
    assert.ok(!h.win().visible);
  });

  test('no last report at all: it does not say Finishing for ever', async (t) => {
    const h = rig(t); await h.start(); h.panel.stopRequested(); await h.tick(181000);
    assert.strictEqual(h.view().icon, 'done');
  });
});

describe('what it says', () => {
  test('a switch of windows is on the panel within 200 ms, with no word spoken; icons arrive when known', async (t) => {
    const h = rig(t); await h.start();
    assert.deepStrictEqual(h.view().target, { name: 'Notepad', icon: 'data:image/png;base64,AA' });
    h.look = { ...h.look, paused: true, why: 'other-window', front: CHROME };
    await h.tick(200);
    assert.deepStrictEqual([h.view().icon, h.view().front], ['paused', { name: 'Chrome' }]);
    await h.act('type-here');
    assert.deepStrictEqual(h.retargets, ['B'], 'the window it offered, not whatever is in front by then');
  });
  test('the desktop, our own window and administrator windows are never offered', async (t) => {
    const h = rig(t); await h.start();
    for (const front of [{ hwnd: 'S', className: 'Progman', processName: 'explorer.exe' }, { hwnd: 'O', pid: 42 }, { ...CHROME, elevated: true }, { ...CHROME, probablyElevated: true }]) {
      h.look = { ...h.look, paused: true, why: 'x', front }; await h.tick(200);
      assert.deepStrictEqual([h.view().icon, h.view().front], ['paused', null]);
    }
  });
  test('Stop asks once; it does nothing after the end', async (t) => {
    const h = rig(t); await h.start(); await h.act('stop'); assert.strictEqual(h.stops, 1);
    h.panel.stopRequested(); await h.act('stop'); assert.strictEqual(h.stops, 1);
  });
  test('Listening is only claimed once the microphone was heard; the meter is 0 after the stop', async (t) => {
    const h = rig(t); await h.start();
    assert.match(h.view().message, /Starting/);
    await h.handlers.get('live:level')({}, 0.4);
    assert.match(h.view().message, /Starting/, 'sound arrives before it is safe to talk');
    await h.handlers.get('capture:mic-ready')({});
    assert.match(h.view().message, /Listening/);
    h.panel.stopRequested(); await h.handlers.get('live:level')({}, 0.9);
    assert.deepStrictEqual(h.win().webContents.sent.filter(([c]) => c === 'live-panel:level').map(([, v]) => v), [0.4, 0, 0]);
  });
  test('no dictated text in the log', async (t) => {
    const h = rig(t); await h.start(); h.panel.update(say('zebra quartz')); await flush(); await h.act('type-here');
    assert.ok(!h.logs.some((l) => /zebra|quartz/.test(l)));
  });
});

describe('dragging and size', () => {
  const drag = async (h, from, to, start = 'drag-start') => { h.cursor = from; await h.act(start); h.cursor = to; await h.act('drag-move'); };

  test('a click moves and saves nothing; a drag follows, shows where it lands, lands there and is remembered', async (t) => {
    const h = rig(t); await h.start(); const home = h.win().rect;
    await h.dragBy(2, 1);
    assert.deepStrictEqual([h.win().rect, h.written.length], [home, 0]);
    await drag(h, { x: 1300, y: 1010 }, { x: 194, y: 160 });
    assert.deepStrictEqual([h.win().rect.x, h.win().rect.y], [10, 150]);
    h.outline().emit('ready-to-show');
    assert.ok(h.outline().visible && h.outline().ignores && h.outline().opts.focusable === false);
    assert.strictEqual(h.outline().rect.x, 0);
    const landing = h.outline().rect;
    await h.act('drag-end');
    assert.deepStrictEqual(h.win().rect, landing); assert.ok(!h.outline().visible);
    assert.strictEqual(h.written.length, 1);
    const again = rig({ mock: { timers: { enable() {} } } }, { stored: h.written[0] }); await again.start();
    assert.deepStrictEqual(again.win().rect, landing);
  });

  test('a flick whose last move was never reported still lands where the pointer was let go', async (t) => {
    const h = rig(t); await h.start();
    h.cursor = { x: 1300, y: 1010 }; await h.act('drag-start'); h.cursor = { x: 900, y: 510 }; await h.act('drag-end');
    assert.deepStrictEqual([h.win().rect.x, h.win().rect.y], [716, 500]);
  });

  test('pulling an end: the window keeps its size until release, then one step; the other end stays', async (t) => {
    const h = rig(t); await h.start(); const w = h.win(); const before = w.rect;
    await drag(h, { x: 1117, y: 1010 }, { x: 917, y: 1010 }, 'resize-l');
    assert.deepStrictEqual(w.rect, before);
    w.calls.length = 0; await h.act('drag-end');
    assert.strictEqual(w.calls.filter((c) => c[0] === 'setBounds').length, 1);
    assert.deepStrictEqual([w.rect.width, w.rect.x + w.rect.width], [620, before.x + before.width]);
  });

  test('pulling the top edge adds a line of the same text, upward, in one step; it is remembered', async (t) => {
    const h = rig(t); await h.start(); const w = h.win(); const before = w.rect;
    await drag(h, { x: 1300, y: 1001 }, { x: 1300, y: 989 }, 'resize-t'); w.calls.length = 0; await h.act('drag-end');
    assert.deepStrictEqual([w.rect.height, w.rect.y + w.rect.height, h.view().lines], [44, before.y + before.height, 2]);
    assert.strictEqual(w.calls.filter((c) => c[0] === 'setBounds').length, 1);
    h.panel.update(END); h.panel.finished({}); await flush();
    assert.strictEqual(w.rect.height, 44, 'stopping changes nothing about its size');
    assert.strictEqual(h.written.at(-1).lines, 2);
  });

  test('text sizes step, the line follows, their number shows for a moment', async (t) => {
    const h = rig(t); await h.start();
    await h.act('bigger');
    assert.deepStrictEqual([h.view().size, h.view().sizeNote], [16, '16 px']);
    await h.tick(1600); assert.strictEqual(h.view().sizeNote, null);
    for (let i = 0; i < 6; i++) await h.act('bigger');
    assert.deepStrictEqual([h.view().size, h.view().sizeNote, h.win().rect.height, h.win().rect.y], [28, '28 px max', 40, 992]);
    await h.act('size-reset'); assert.deepStrictEqual([h.view().size, h.win().rect.height], [14, 32]);
  });

  test('a resting pointer widens it away from Stop, it shrinks after leaving, and that is never saved', async (t) => {
    const h = rig(t, { stored: { ax: 'clock', ay: 'end', x: null, y: null, w: 300, lines: 1, size: 14 } }); await h.start(); const before = h.win().rect;
    await h.act('hover-on'); await h.act('rest');
    assert.deepStrictEqual([h.win().rect.width, h.win().rect.x + 420], [420, before.x + before.width]);
    await h.act('hover-off'); await h.tick(500); assert.strictEqual(h.win().rect.width, 420);
    await h.tick(400); assert.deepStrictEqual(h.win().rect, before);
    assert.strictEqual(h.written.length, 0);
  });

  test('a screen change during a drag drops the drag unsaved and keeps the panel on screen', async (t) => {
    const h = rig(t); await h.start();
    await drag(h, { x: 0, y: 0 }, { x: -300, y: -300 });
    h.area = { x: 0, y: 0, width: 1280, height: 672 }; h.bounds = { x: 0, y: 0, width: 1280, height: 720 }; h.panel.displaysChanged();
    assert.deepStrictEqual(h.win().rect, { x: 476, y: 640, width: 420, height: 32 });
    await h.act('drag-end'); assert.strictEqual(h.written.length, 0);
  });

  test('Reset position goes home and forgets', async (t) => {
    const h = rig(t); await h.start(); await h.dragBy(-900, -500); await h.act('bigger');
    await h.handlers.get('live-panel:reset-position')({});
    assert.deepStrictEqual(h.win().rect, { x: 1116, y: 1000, width: 420, height: 32 });
    assert.deepStrictEqual([h.view().lines, h.view().size], [1, 14]);
  });
});

describe('in the taskbar', () => {
  /** A stand-in for inject/taskbar-win32.js. */
  const fakeBar = () => {
    const f = { above: true, full: false, hide: false, trayLeft: 1700, hwnd: 100, calls: [] };
    f.api = {
      find: () => (f.hwnd ? { hwnd: f.hwnd, rect: { x: 0, y: 1032, width: 1920, height: 48 }, trayLeft: f.trayLeft } : null),
      autoHide: () => f.hide, isAbove: () => f.above, raise: (h, tb) => { f.calls.push(['raise', Number(h), tb]); f.above = true; },
      fullScreen: () => f.full, corners: (_h, k) => { f.calls.push(['corners', k]); return true; },
    };
    return f;
  };
  async function docked(t) {
    const bar = fakeBar(); const h = rig(t, { taskbar: bar.api }); await h.start(); await h.dragBy(-100, 40);
    bar.calls.length = 0;
    return { h, bar };
  }

  test('dropped on it, it stays there: centred, small corners, and it says so to the page', async (t) => {
    const { h } = await docked(t);
    assert.deepStrictEqual(h.win().rect, { x: 1016, y: 1040, width: 420, height: 32 });
    assert.deepStrictEqual([h.view().inBar, h.view().edges], [true, 'lrt']);
    await h.act('rest'); assert.strictEqual(h.win().rect.width, 420, 'never widens over the icons');
  });

  test('when a click puts the taskbar in front, it is back within one look; otherwise nothing is touched', async (t) => {
    const { h, bar } = await docked(t);
    await h.tick(1000); assert.deepStrictEqual(bar.calls, []);
    bar.above = false; await h.tick(200);
    assert.deepStrictEqual(bar.calls, [['raise', 7, 100]]);
    bar.above = null; bar.calls.length = 0; await h.tick(1000);
    assert.deepStrictEqual(bar.calls, [], 'the taskbar itself is not on top: left alone');
  });

  test('a full-screen app: hidden after two looks, back afterwards without taking focus; one odd look does nothing', async (t) => {
    const { h, bar } = await docked(t);
    bar.full = true; await h.tick(200); bar.full = false; await h.tick(200); assert.ok(h.win().visible);
    bar.full = true; await h.tick(200); await h.tick(200); assert.ok(!h.win().visible);
    h.win().calls.length = 0; bar.full = false; await h.tick(200); assert.ok(h.win().visible);
    assert.ok(h.win().calls.some((c) => c[0] === 'setBounds' && c[1].height === 33), 'and awake to clicks');
  });

  test('tray icons grow, or the taskbar starts to hide: it moves out of their way and comes back', async (t) => {
    const { h, bar } = await docked(t);
    bar.trayLeft = 1400; await h.tick(200); assert.strictEqual(h.win().rect.x, 1400 - 4 - 420);
    bar.hide = true; for (let i = 0; i < 16; i++) await h.tick(200); assert.strictEqual(h.win().rect.y, 1032 - 48 - 32);
    bar.hide = false; bar.trayLeft = 1700; for (let i = 0; i < 16; i++) await h.tick(200); assert.deepStrictEqual(h.win().rect, { x: 1016, y: 1040, width: 420, height: 32 });
  });

  test('the window is closed under us while Explorer restarts: a new one is there a second later, with the words', async (t) => {
    const { h, bar } = await docked(t); h.panel.update(say('one two')); await flush();
    h.win().destroy(); bar.hwnd = 0; await flush();
    await h.tick(1000);
    assert.ok(h.win().visible); assert.match(h.view().typed + h.view().rest, /one two/);
    bar.hwnd = 200; bar.above = false; await h.tick(200); assert.deepStrictEqual(bar.calls.at(-1), ['raise', 7, 200], 'the new taskbar');
  });
});

describe('Ctrl+Alt+Z on the same line', () => {
  test('the whole story: same window, same place, clock, words, gone', async (t) => {
    const h = rig(t); await h.start(); h.panel.update(END); h.panel.finished({}); await h.tick(4100);
    const place = h.win().rect;
    h.panel.recordStarted(); await flush();
    assert.ok(h.win().visible); assert.deepStrictEqual(h.win().rect, place); assert.strictEqual(h.windows.length, 1);
    assert.match(h.view().message, /Starting/);
    await h.handlers.get('capture:mic-ready')({}); await h.tick(1000); await h.tick(1000);
    assert.deepStrictEqual([h.view().message, h.view().fact], ['Listening\u2026', '0:02']);
    await h.act('stop'); assert.strictEqual(h.stopped, 'record');
    h.panel.signal('processing', undefined, false); await h.tick(3000);
    assert.deepStrictEqual([h.view().icon, h.view().fact], ['processing', '0:02'], 'the clock stopped');
    h.panel.signal('done', undefined, false); h.panel.recorded('Send it today.'); await flush();
    assert.deepStrictEqual([h.view().icon, h.view().typed], ['done', 'Send it today.']);
    h.panel.signal('ready', undefined, true); assert.ok(h.win().visible, 'the toolbar icon going back does not cut it short');
    await h.tick(4100); assert.ok(!h.win().visible);
    assert.ok(!h.logs.some((l) => /Send/.test(l)));
  });

  test('a refused press says why and leaves; a dropped recording leaves at once; a lost one says so', async (t) => {
    const h = rig(t);
    h.panel.signal('loading', undefined, true); await flush(); assert.strictEqual(h.windows.length, 0);
    h.panel.signal('loading', 'Not recording: GPU model is still loading', false); await flush();
    assert.ok(h.win().visible); await h.tick(7000); assert.ok(h.win().visible); await h.tick(1100); assert.ok(!h.win().visible);
    h.panel.recordStarted(); await flush(); h.panel.signal('ready', undefined, true); assert.ok(!h.win().visible);
    h.panel.recordStarted(); await flush(); h.panel.lost(); await flush();
    assert.match(h.view().message, /recording was lost/);
  });

  test('with the setting off it stays away', async (t) => {
    const h = rig(t, { enabled: false }); h.panel.recordStarted(); h.panel.signal('processing', undefined, false); await flush();
    assert.strictEqual(h.windows.length, 0);
  });
});

test('only the panel page may act, and only with known actions', async (t) => {
  const h = rig(t); await h.start();
  const ask = h.handlers.get('live-panel:action'); const me = { sender: h.win().webContents };
  assert.strictEqual((await ask({ sender: {} }, { type: 'stop' })).success, false);
  for (const bad of [null, 'stop', {}, { type: 'quit' }, { type: 'constructor' }]) assert.strictEqual((await ask(me, bad)).success, false);
  assert.strictEqual(h.stops, 0);
  assert.strictEqual(await h.handlers.get('live-panel:get-state')({ sender: {} }), null);
});

test('the switch makes it an ordinary window', async (t) => {
  const h = rig(t, { noFocus: false }); await h.start();
  assert.strictEqual(h.win().opts.focusable, true);
});
