/**
 * The live panel on screen: its window, the landing outline, dragging, and when it leaves. What it says comes from
 * live-panel-state.js, where it goes from panel-bounds.js; the page only draws the last view and reports gestures.
 *
 * Window rules (sources in _review/full-scan/research/taskbar-tie-in.md):
 *  - never takes focus (`focusable: false`): the app being typed into keeps its cursor through every click and drag;
 *  - its size is kept here, never read back (getBounds() can differ from what was set: Electron issue 55245);
 *  - every change is ONE setBounds, so growing upward never shows the bottom edge moving;
 *  - no system frame (`thickFrame: false`): that frame reaches about 8 px past what is seen and would eat clicks on the taskbar;
 *  - in the taskbar it is still our own window, lying on it (`seat`): never a child of it, nothing is injected;
 *  - after each show it is resized by 1 px and back: showInactive() after hide() can leave the page deaf to clicks.
 * Dictated text is sent to the page and nowhere else; it is never logged.
 */
const bounds = require('./panel-bounds');
const { createPanelState } = require('./live-panel-state');
const { appName, isShell, isElevated } = require('./app-names');

const LOOK_MS = 200; // how soon a window switch turns the panel amber
const LEAVE_MS = 4000;
const LEAVE_TROUBLE_MS = 8000; // a problem takes longer to read than a "done"
const LEAVE_AFTER_HOVER_MS = 1500;
const SEEN_AFTER_MS = 1000; // a pointer already lying there when the notice appears has not read it yet
const SIZE_NOTE_MS = 1500;
const ASIDE_MS = 4000; // a refused other key is said this long, then the recording's own words again
const AUTO_HIDE_MS = 3000; // asking Windows for auto-hide waits on Explorer: not on every look
const GROW_BACK_MS = 800;
const SEAT_MS = 200;
const REBUILD_AFTER_CLOSE_MS = 1000;
const FINISH_LIMIT_MS = 180000; // no last report by then: say it is off rather than "Finishing" for ever
const ACTIONS = new Set(['drag-start', 'drag-move', 'drag-end', 'resize-l', 'resize-r', 'resize-t', 'resize-b', 'rest', 'hover-on', 'hover-off', 'stop', 'type-here', 'close',
  'bigger', 'smaller', 'size-reset', 'copy-again']);

/**
 * @param {object} d
 * @param {Function} d.BrowserWindow
 * @param {object}   d.screen         Electron's
 * @param {object}   d.nativeTheme    Electron's
 * @param {object}   d.typer          live-typer: look(), retarget(hwnd)
 * @param {Function} d.onStop         (session: 'live' | 'record') the Stop button
 * @param {Function} d.onCopyAgain    () "Try again"
 * @param {Function} d.enabled        () -> the setting
 * @param {Function} d.loadPage       (win) load the page into the panel window
 * @param {Function} d.prepare        (win) navigation lock, console forwarding
 * @param {Function} d.waitReady      (win) -> Promise<{ok, reason?}>
 * @param {string}   d.preload
 * @param {string}   d.outlineFile
 * @param {object}   d.store          {read() -> object|null, write(record)}
 * @param {Function} [d.icon]         (path) -> Promise<data URL | null>
 * @param {Function} [d.isOwn]        (foregroundInfo) -> it is a window of ours
 * @param {Function} [d.stopKey]      (session) -> the label of the key that stops it
 * @param {object}   [d.taskbar]      inject/taskbar-win32.js; without it the panel can lie on the taskbar but not mend its order
 * @param {boolean}  [d.noFocus]      false: an ordinary window (switch panelNoFocus)
 */
function createLivePanel(d) {
  const { BrowserWindow, screen, nativeTheme, typer, store, log = () => {}, icon = async () => null, isOwn = () => false,
    stopKey = () => '', noFocus = true, isQuitting = () => false, taskbar = null } = d;
  const state = createPanelState();
  let record = bounds.sanitize(store.read());
  let win = null;
  let ready = false; // the page is up
  let building = null;
  let failed = false; // it could not be built at this session's start: typing then follows the focus, as with the setting off
  let wasShown = false; // this session's panel has been on screen
  let visible = false;
  let shown = null; // the rectangle last set
  let outline = null;
  let outlineReady = false;
  let gesture = null;
  let grown = false; // widened by a resting pointer; never saved
  let fullReadings = 0;
  let autoHide = false;
  let autoHideAt = -Infinity;
  let away = false; // hidden for a full-screen app
  let hovering = false;
  let seen = false;
  let doneAt = 0;
  let sizeNote = null;
  let front = null; // the window "Type in" was offered for
  let lastSent = '';
  const icons = new Map();
  const timers = {};

  const alive = (w) => !!w && !w.isDestroyed();
  const after = (name, ms, fn) => { clearTimeout(timers[name]); timers[name] = setTimeout(() => { timers[name] = null; fn(); }, ms); timers[name]?.unref?.(); };
  const cancel = (name) => { clearTimeout(timers[name]); timers[name] = null; };
  let on = d.enabled() !== false; // read at each start and when the setting changes, not on every look
  const enabled = () => on;
  const running = () => state.phase() === 'live' || state.phase() === 'finishing';
  /**
   * The panel can show what typing does: only then may a switch of windows hold the words back. Both sides are settled at
   * the start of a session: words that wait must never be let loose into whatever window is in front.
   */
  const usable = () => enabled() && !failed;

  // ── drawing ──
  function view() {
    const at = where();
    const r = shown || bounds.place(record, at);
    return {
      ...state.view(Date.now()), ...bounds.look(record, r, at), size: record.size, lineHeight: bounds.LINE_HEIGHT[record.size],
      sizeNote, dark: !!nativeTheme.shouldUseDarkColorsForSystemIntegratedUI, stopKey: stopKey(state.session()),
    };
  }
  function draw() {
    if (!alive(win) || !ready) return;
    const v = view();
    const text = JSON.stringify(v);
    if (text === lastSent) return;
    lastSent = text;
    win.webContents.send('live-panel:state', v);
  }

  // ── placing ──
  const physical = (display) => { try { return screen.dipToScreenRect(null, display.bounds); } catch (_e) { return null; } };
  const barOn = (display) => { const p = taskbar && physical(display); return p ? taskbar.find(p) : null; };
  function displayOf() {
    const p = bounds.screenPoint(record);
    return p ? screen.getDisplayNearestPoint(p) : screen.getPrimaryDisplay();
  }
  /** The work area, and whether and where the taskbar can be used (panel-bounds.js: a spot). */
  function where(display = displayOf()) {
    if (taskbar && Date.now() - autoHideAt >= AUTO_HIDE_MS) { autoHide = taskbar.autoHide(); autoHideAt = Date.now(); }
    const hidden = autoHide;
    const strip = hidden ? null : bounds.taskbarStrip(display);
    let limit = null;
    if (strip) {
      const found = barOn(display);
      if (found && found.trayLeft !== null) { try { limit = screen.screenToDipRect(null, { x: found.trayLeft, y: found.rect.y, width: 1, height: 1 }).x; } catch (_e) { /* no limit */ } }
    }
    return { area: display.workArea, bar: strip, lift: hidden ? 48 : 0, limit };
  }
  const place = () => { const at = where(); return (grown && bounds.grown(record, at)) || bounds.place(record, at); };
  const rectOf = ({ x, y, width, height }) => ({ x, y, width, height });
  function layout() {
    shown = place();
    if (!alive(win)) return;
    win.setBounds(rectOf(shown));
    corners();
  }
  const handle = () => { try { const b = win.getNativeWindowHandle(); return b.length >= 8 ? b.readBigUInt64LE(0) : BigInt(b.readUInt32LE(0)); } catch (_e) { return null; } };
  /** Square where it is joined to something, small in the taskbar, round when it floats. */
  let cornersNow = null;
  function corners() {
    if (!taskbar) return;
    const l = bounds.look(record, shown, where());
    const kind = l.inBar ? 'small' : l.docked ? 'square' : 'round';
    if (kind === cornersNow) return;
    const h = handle();
    if (h !== null && taskbar.corners(h, kind)) cornersNow = kind;
  }
  function save() { try { store.write(record); } catch (e) { log(`Live panel: place not saved (${e && e.message})`); } }

  // ── the window ──
  function build() {
    if (alive(win)) return building || Promise.resolve(ready);
    shown = place();
    ready = false; lastSent = '';
    const w = new BrowserWindow({
      ...rectOf(shown), show: false, frame: false, resizable: false, minimizable: false, maximizable: false, fullscreenable: false,
      focusable: !noFocus, skipTaskbar: true, alwaysOnTop: true, transparent: false, thickFrame: false, type: 'toolbar',
      backgroundColor: nativeTheme.shouldUseDarkColorsForSystemIntegratedUI ? '#1F2124' : '#F9F9F9', title: 'MVP-Echo live typing',
      webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, preload: d.preload },
    });
    win = w;
    d.prepare(w);
    const lost = (why) => {
      if (win !== w) return;
      log(`Live panel: window lost (${why})`);
      win = null; ready = false; visible = false; building = null; hovering = false; cornersNow = null; cancel('seat');
      endGesture(false);
      if (!w.isDestroyed()) w.destroy();
    };
    w.on('closed', () => {
      if (win !== w) return;
      lost('closed');
      if (!isQuitting() && state.phase() !== 'idle') after('rebuild', REBUILD_AFTER_CLOSE_MS, () => { if (state.phase() !== 'idle') show().catch(() => {}); });
    });
    w.webContents.on('render-process-gone', (_e, details) => {
      const first = !rebuilt;
      rebuilt = true;
      lost(details && details.reason);
      if (first && state.phase() !== 'idle') show();
      else if (state.phase() === 'live' && state.session() === 'live') { log('Live panel: lost twice; ending the session'); d.onStop('live'); } // never typing unseen
    });
    building = d.waitReady(w).then((r) => {
      building = null;
      if (win !== w) return false;
      if (!r.ok) { lost(r.reason); return false; }
      ready = true;
      return true;
    });
    d.loadPage(w);
    return building;
  }
  let rebuilt = false; // one rebuild per session

  async function show() {
    if (isQuitting() || !usable()) return;
    const ok = await build();
    if (!ok) {
      if (alive(win)) return; // another attempt is on its way
      if (state.phase() !== 'live' || state.session() !== 'live') { failed = true; return; }
      const s = wasShown ? null : await typer.look().catch(() => null);
      // Letting words that wait loose into whatever is in front is worse than stopping: they go to the clipboard.
      if (wasShown || (s && s.paused)) { log('Live panel: not available; ending the session'); d.onStop('live'); return; }
      failed = true;
      log('Live panel: not available; typing follows the focus');
      return;
    }
    if (state.phase() === 'idle' || !usable() || isQuitting()) return; // it ended while the window was being built
    draw();
    if (visible) return;
    visible = true; wasShown = true; away = false; fullReadings = 0;
    layout();
    // Do not rely on the constructor's alwaysOnTop alone (Electron issue 25388).
    try { win.setAlwaysOnTop(true, 'screen-saver'); } catch (_e) { /* best effort */ }
    appear();
    draw();
    seat();
  }
  /** On screen without focus, and awake: see the 1 px rule at the top. */
  function appear() {
    win.showInactive();
    const r = rectOf(shown);
    win.setBounds({ ...r, height: r.height + 1 });
    win.setBounds(r);
  }

  function hide() {
    cancel('leave');
    endGesture(false);
    hovering = false;
    visible = false;
    grown = false;
    cancel('seat'); cancel('shrink');
    if (alive(win)) win.hide();
  }

  // ── lying in the taskbar ──
  /** Every 200 ms while it lies in the taskbar: stay in front of it, get out of the way of a full-screen app. */
  function seat() {
    cancel('seat');
    if (!visible || !alive(win)) return;
    after('seat', SEAT_MS, seat);
    if (!taskbar || gesture) return;
    const display = displayOf();
    const at = where(display);
    // The taskbar moved, hid, changed height, or its tray icons grew: follow it.
    const next = (grown && bounds.grown(record, at)) || bounds.place(record, at);
    if (JSON.stringify(next) !== JSON.stringify(shown)) { layout(); draw(); }
    if (record.ay !== 'bar' || !at.bar) { comeBack(); return; }
    const screenRect = physical(display);
    fullReadings = screenRect && taskbar.fullScreen(screenRect, isShell) ? fullReadings + 1 : 0;
    if (fullReadings >= 2) {
      if (!away) { away = true; win.hide(); }
      return;
    }
    if (fullReadings === 0) comeBack();
    if (away) return;
    const found = barOn(display);
    const h = handle();
    if (!found || h === null) return;
    if (taskbar.isAbove(h, found.hwnd) === false) taskbar.raise(h, found.hwnd);
  }
  function comeBack() {
    if (!away) return;
    away = false;
    layout();
    appear();
  }

  // ── leaving ──
  function leave() {
    if (state.phase() !== 'done') return;
    hide();
    state.leave();
    front = null;
    draw();
  }
  const stay = () => (state.trouble() ? LEAVE_TROUBLE_MS : LEAVE_MS);
  function armLeave(ms = stay()) {
    cancel('leave');
    if (state.phase() !== 'done' || hovering || gesture) return;
    if (state.needsAttention() && (!seen || state.failedCopy())) return; // a notice about words waits to be looked at
    after('leave', ms, () => { if (!hovering && !gesture) leave(); });
  }

  // ── what is typed where ──
  let looking = false;
  let lookAgain = false;
  async function look() {
    if (looking) { lookAgain = true; return; }
    looking = true;
    try {
      do {
        lookAgain = false;
        const s = await typer.look();
        if (!running() || state.session() !== 'live') break;
        state.look(describe(s));
        draw();
      } while (lookAgain);
    } catch (e) { log(`Live panel: look failed (${e && e.message})`); } finally { looking = false; }
  }
  function describe(s) {
    if (!s || !s.active) return { active: false };
    front = s.paused ? s.front : null;
    const elevated = isElevated(front);
    return {
      active: true, paused: s.paused, why: s.why, typed: s.typed, keyHeld: s.keyHeld,
      target: s.target ? { name: appName(s.target), icon: iconOf(s.target) } : null,
      front: front ? { name: appName(front), elevated, canType: !elevated && !isOwn(front) && !isShell(front) && s.why !== 'unknown' } : null,
    };
  }
  /** The icon if it is known already; otherwise it is fetched and the next view has it. */
  function iconOf(fg) {
    const file = fg.processPath;
    if (!file) return null;
    if (!icons.has(file)) {
      icons.set(file, null);
      Promise.resolve().then(() => icon(file)).then((url) => { if (url) { icons.set(file, url); look(); } }).catch(() => {});
    }
    return icons.get(file);
  }
  function watch() {
    after('look', LOOK_MS, () => { if (state.phase() !== 'live' || state.session() !== 'live') return; look(); watch(); });
  }

  // ── session events ──
  /** A session began, of either kind: the line appears, or is reused where it is. */
  function begun() {
    cancel('leave'); cancel('finish'); cancel('note'); cancel('look');
    endGesture(false);
    failed = false; wasShown = visible; rebuilt = false; seen = false; grown = false; sizeNote = null; front = null;
    on = d.enabled() !== false;
    if (!on) { if (visible) hide(); return; }
    draw();
    show().catch((e) => { failed = true; log(`Live panel: could not show (${e && e.message})`); });
  }
  /** It is over; the line leaves by itself unless something on it still has to be read. */
  function over() {
    cancel('finish'); cancel('look'); cancel('tick');
    doneAt = Date.now();
    seen = false;
    meter(0);
    draw();
    armLeave();
  }

  function update(v) {
    const change = state.update(v);
    if (change === 'started') {
      begun();
      if (!on) return;
      look(); watch();
      return;
    }
    if (!change) return;
    if (change === 'ended') cancel('look');
    draw();
    if (change === 'ended') look();
  }
  function stopRequested() {
    if (!state.stopRequested()) return;
    meter(0);
    draw();
    after('finish', FINISH_LIMIT_MS, () => { log('Live panel: no last report; closing'); finished({ count: 0, ok: true }); });
  }
  /** Every settled word is typed, or on the clipboard, or neither (live-finish.js). */
  function finished(r) { if (state.finished(r)) over(); }

  /** Ctrl+Alt+Z: a recording began. What follows comes through signal(), like the toolbar icon. */
  function recordStarted() { state.recordStarted(); begun(); }
  function recorded(text) { if (state.recorded(text)) draw(); }
  function signal(icon, detail, baseline) {
    const change = state.signal(icon, detail, baseline, Date.now());
    if (!change) return;
    if (change === 'started') begun();
    if (change === 'changed') after('aside', ASIDE_MS, () => { if (state.asideOver()) draw(); });
    if (state.phase() !== 'live') { cancel('tick'); meter(0); }
    if (state.phase() === 'done') {
      over();
      if (change === 'ended' && baseline) leave(); // dropped: nothing to read
    } else draw();
  }
  /** The capture page is gone. A live session has its own end (live-ipc.js); a recording ends here. */
  function recorderLost() { if (state.session() === 'record' && running()) signal('error', 'The recording was lost: the audio process stopped', false); }

  /** The moment of the start sound: now it may be spoken to. */
  function micReady() {
    if (!state.micReady(Date.now())) return;
    draw();
    tick();
  }
  function tick() { after('tick', 1000, () => { if (!state.ticking()) return; draw(); tick(); }); }
  function level(value) {
    if (typeof value !== 'number' || !Number.isFinite(value)) return;
    meter(state.phase() === 'live' ? value : 0);
  }
  function meter(value) { if (alive(win) && ready && visible) win.webContents.send('live-panel:level', Math.min(1, Math.max(0, value))); }

  // ── dragging and resizing ──
  function startGesture(edge = null) {
    endGesture(false);
    if (!visible || !shown) return;
    gesture = { edge, from: screen.getCursorScreenPoint(), start: rectOf(shown), land: null };
    cancel('leave'); cancel('shrink');
  }
  function moveGesture() {
    if (!gesture) return;
    const p = screen.getCursorScreenPoint();
    const dx = p.x - gesture.from.x;
    const dy = p.y - gesture.from.y;
    if (!gesture.land && !bounds.moved(dx, dy)) return;
    if (gesture.edge) { // the outline shows the new size; it is applied once, on release
      gesture.land = bounds.resize(record, gesture.start, gesture.edge, dx, dy, where());
    } else {
      const { rect, land } = bounds.drag(record, gesture.start, p, dx, dy, where(screen.getDisplayNearestPoint(p)));
      gesture.land = land;
      shown = rect;
      win.setBounds(rect);
    }
    showOutline(landing());
  }
  /** Where it would land, on the screen the pointer is on. */
  const landing = () => rectOf(bounds.place(gesture.land, where(gesture.edge ? displayOf() : screen.getDisplayNearestPoint(screen.getCursorScreenPoint()))));
  function endGesture(keep) {
    const g = gesture;
    gesture = null;
    showOutline(null);
    if (!g || !g.land) return;
    if (keep) { record = g.land; grown = false; save(); }
    if (!alive(win)) return;
    layout();
    draw();
    seat();
  }
  function showOutline(r) {
    if (!r) { if (alive(outline)) outline.hide(); return; }
    const box = r;
    if (!alive(outline)) {
      outlineReady = false;
      const w = new BrowserWindow({
        ...box, show: false, frame: false, transparent: true, resizable: false, focusable: false, skipTaskbar: true, alwaysOnTop: true,
        hasShadow: false, thickFrame: false, type: 'toolbar', webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
      });
      outline = w;
      w.setIgnoreMouseEvents(true);
      w.once('ready-to-show', () => { outlineReady = true; if (gesture && gesture.land) showOutline(landing()); });
      w.loadFile(d.outlineFile);
      return;
    }
    if (!outlineReady) return;
    outline.setBounds(box);
    if (outline.isVisible()) return;
    outline.setAlwaysOnTop(true, 'pop-up-menu'); // above the taskbar, below the panel
    outline.showInactive();
    win.moveTop();
  }

  // ── the page's buttons ──
  function setSize(size) {
    const same = size === record.size;
    record = bounds.setSize(record, size, where());
    sizeNote = `${size} px${same && bounds.stepSize(size, 1) === size ? ' max' : same && bounds.stepSize(size, -1) === size ? ' min' : ''}`;
    after('note', SIZE_NOTE_MS, () => { sizeNote = null; draw(); });
    layout(); draw(); save();
  }
  const run = {
    'drag-start': () => startGesture(),
    'resize-l': () => startGesture('l'), 'resize-r': () => startGesture('r'), 'resize-t': () => startGesture('t'), 'resize-b': () => startGesture('b'),
    'drag-move': moveGesture,
    // Once more where the pointer is now: a quick flick can end before its last move was reported.
    'drag-end': () => { moveGesture(); endGesture(true); armLeave(); },
    'hover-on': () => { hovering = true; cancel('leave'); cancel('shrink'); },
    rest: () => { // a pointer that rests on it, not one that passes
      if (grown || gesture || state.phase() !== 'live' || !bounds.grown(record, where())) return;
      grown = true; layout(); draw();
    },
    'hover-off': () => {
      hovering = false;
      if (grown) after('shrink', GROW_BACK_MS, () => { if (hovering || gesture || !grown) return; grown = false; layout(); draw(); });
      if (state.phase() !== 'done') return;
      seen = Date.now() - doneAt >= SEEN_AFTER_MS;
      armLeave(Math.max(LEAVE_AFTER_HOVER_MS, stay() - (Date.now() - doneAt)));
    },
    stop: () => { if (state.phase() === 'live') d.onStop(state.session()); },
    'type-here': async () => {
      if (!front) return;
      const r = await typer.retarget(front.hwnd);
      if (!r.ok) log(`Live panel: "Type in" refused (${r.code})`);
      look();
    },
    close: leave,
    bigger: () => setSize(bounds.stepSize(record.size, 1)),
    smaller: () => setSize(bounds.stepSize(record.size, -1)),
    'size-reset': () => setSize(bounds.BASE_SIZE),
    'copy-again': () => { if (state.failedCopy()) d.onCopyAgain(); },
  };
  const fromPage = (event) => alive(win) && !!event && event.sender === win.webContents;

  function action(event, a) {
    if (!fromPage(event)) return { success: false, error: 'not the live panel' };
    if (!a || typeof a !== 'object' || !ACTIONS.has(a.type)) return { success: false, error: 'unknown action' };
    try { Promise.resolve(run[a.type]()).catch((e) => log(`Live panel: ${a.type} failed (${e && e.message})`)); } catch (e) {
      log(`Live panel: ${a.type} failed (${e && e.message})`);
      return { success: false, error: 'failed' };
    }
    return { success: true };
  }

  /** Settings: back to the taskbar's line by the clock, small, normal text size. */
  function resetPosition() {
    endGesture(false);
    grown = false;
    record = bounds.home();
    save();
    layout(); draw(); seat();
    return { success: true };
  }

  /** A screen came, went or changed; or the PC woke up. The saved place is untouched. */
  function displaysChanged() {
    endGesture(false);
    if (!visible) { shown = null; return; }
    layout(); draw();
    try { win.setAlwaysOnTop(true, 'screen-saver'); } catch (_e) { /* best effort */ }
    seat();
  }

  /** The setting was flipped: a running session keeps the panel it started with (or without); the next one follows it. */
  function settingChanged() {
    if (!running()) { on = d.enabled() !== false; if (!on && visible) leave(); }
  }

  function register(ipcMain) {
    ipcMain.handle('live-panel:get-state', async (event) => (fromPage(event) ? view() : null));
    ipcMain.handle('live-panel:action', async (event, a) => action(event, a));
    ipcMain.handle('live-panel:reset-position', async () => resetPosition());
    ipcMain.handle('capture:mic-ready', async () => { micReady(); return { success: true }; });
    ipcMain.handle('live:level', async (_event, value) => { level(value); return { success: true }; });
  }

  function destroy() {
    for (const name of Object.keys(timers)) cancel(name);
    for (const w of [outline, win]) if (alive(w)) w.destroy();
  }

  nativeTheme.on?.('updated', draw);

  return { register, update, look, stopRequested, finished, recordStarted, recorded, signal, lost: recorderLost, micReady, level, usable, displaysChanged, settingChanged, resetPosition, destroy, window: () => win };
}

module.exports = { createLivePanel, LEAVE_MS, LOOK_MS };
