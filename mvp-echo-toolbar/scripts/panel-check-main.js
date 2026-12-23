/**
 * Electron entry for a LOCAL look at the live panel. NOT shipped. The real window module, typer, page and sandboxed
 * preload; only the injector (what Windows would answer), the cursor and the clipboard are stand-ins. Real mouse and
 * wheel events go through Chromium. Prints one line per check and saves pictures.
 *   npm run build && node_modules/electron/dist/electron --no-sandbox --ozone-platform=headless --disable-gpu scripts/panel-check-main.js <out dir>
 */
const { app, BrowserWindow, ipcMain, nativeTheme, screen } = require('electron');
const fs = require('fs');
const path = require('path');
const { createLivePanel } = require('../app/main/live-panel-window');
const { createLiveTyper } = require('../app/main/live-type/live-typer');
const { createLiveFinish } = require('../app/main/live-finish');
const { waitForWindowReady } = require('../app/main/window-ready');
const { isShell } = require('../app/main/app-names');
const { createFakeInjector } = require('../test/helpers/live-fake');

const out = path.resolve(process.argv.at(-1));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let bad = 0;
const check = (name, ok, detail = '') => { if (!ok) bad++; console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : ` ${detail}`}`); };

app.whenReady().then(async () => {
  fs.mkdirSync(out, { recursive: true });
  const inj = createFakeInjector();
  const NOTES = { hwnd: 'A', processName: 'notepad.exe', className: 'Notepad', elevated: false };
  const CHROME = { hwnd: 'B', processName: 'chrome.exe', className: 'Chrome_WidgetWin_1', elevated: false };
  inj.setForeground(NOTES);
  const display = { bounds: { x: 0, y: 0, width: 1920, height: 1080 }, workArea: { x: 0, y: 0, width: 1920, height: 1032 } };
  let cursor = { x: 0, y: 0 };
  let clip = '';
  const errors = [];
  const rects = [];
  let lastRect = null;
  // Headless Electron only draws offscreen windows; nothing else about them differs.
  class Offscreen extends BrowserWindow {
    constructor(o) { super({ ...o, webPreferences: { ...o.webPreferences, offscreen: true } }); }
    setBounds(r) { rects.push(r); lastRect = r; super.setBounds(r); }
  }
  let panel;
  const typer = createLiveTyper({ injector: inj, settings: () => ({ enabled: true, markerMode: 'off' }), pinWindow: () => panel.usable(), canTarget: (f) => !isShell(f) });
  const finish = createLiveFinish({ typer, clipboard: { writeText: (s) => { clip = s; }, readText: () => clip }, onResult: (r) => panel.finished(r) });
  const push = async (v) => {
    if (v.active && v.seq === 0) finish.begin();
    const typed = typer.onUpdate(v);
    panel.update(v);
    if (v.active) typed.then(() => panel.look()); else finish.end(v, typed);
    await sleep(120);
  };
  const say = (committed, tentative = '', seq = 1) => push({ active: true, committed, tentative, seq });
  const start = async () => { typer.start({ ...inj.fg }); await push({ active: true, committed: '', tentative: '', seq: 0 }); await sleep(500); };
  let stops = 0;
  let recordStops = 0;
  panel = createLivePanel({
    BrowserWindow: Offscreen, nativeTheme, typer,
    screen: { getPrimaryDisplay: () => display, getDisplayNearestPoint: () => display, getCursorScreenPoint: () => cursor },
    onStop: (session) => { if (session === 'record') { recordStops++; return; } stops++; typer.drain(); panel.stopRequested(); }, onCopyAgain: () => finish.retry(), enabled: () => true,
    preload: path.join(__dirname, '../app/preload/panel-preload.js'), outlineFile: path.join(__dirname, '../app/main/panel-outline.html'),
    loadPage: (w) => w.loadFile(path.join(__dirname, '../dist/renderer/panel.html')),
    prepare: (w) => w.webContents.on('console-message', (e) => { if (e.level === 'error' || e.level === 'warning') errors.push(e.message); }),
    waitReady: (w) => waitForWindowReady(w, 10000), store: { read: () => null, write() {} }, stopKey: () => 'Ctrl+Alt+X', log: (s) => console.log('  log:', s),
  });
  panel.register(ipcMain);

  // Resizing without the mouse, for the width sweep only.
  let actionHandler; panel.register({ handle: (c, f) => { if (c === 'live-panel:action') actionHandler = f; } });
  panel.act = (type) => actionHandler({ sender: wc() }, { type });
  const wc = () => panel.window().webContents;
  const js = (code) => wc().executeJavaScript(code);
  const text = () => js("document.getElementById('p-words').innerText.replace(/\\s+/g, ' ')");
  const fact = () => js("document.querySelector('.p-fact')?.innerText || ''");
  const icon = () => js("document.getElementById('panel').dataset.icon");
  const shot = async (name) => { await sleep(250); await caughtUp(); await sleep(60); fs.writeFileSync(path.join(out, `${name}.png`), (await wc().capturePage()).toPNG()); };
  /** The page has caught up with the window's size (offscreen drawing lags behind). */
  const caughtUp = async () => { for (let i = 0; i < 40; i++) { const r = lastRect; if (await js(`innerWidth === ${r.width} && innerHeight === ${r.height}`)) return; await sleep(50); } };
  const at = async (sel) => (await caughtUp(), js(`(() => { const r = document.querySelector('${sel}').getBoundingClientRect(); return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }; })()`));
  const mouse = (type, p, extra = {}) => wc().sendInputEvent({ type, ...p, button: 'left', clickCount: 1, ...extra });
  const D = { modifiers: ['leftButtonDown'] };
  const click = async (sel) => { const p = await at(sel); mouse('mouseMove', p); mouse('mouseDown', p, D); mouse('mouseUp', p); await sleep(200); };
  const drag = async (sel, from, to) => { const g = await at(sel); cursor = from; mouse('mouseMove', g); mouse('mouseDown', g, D); await sleep(80); cursor = { x: (from.x + to.x) / 2, y: (from.y + to.y) / 2 }; mouse('mouseMove', { x: g.x + 1, y: g.y + 1 }, D); await sleep(200); cursor = to; mouse('mouseMove', { x: g.x + 2, y: g.y }, D); await sleep(200); mouse('mouseUp', g); await sleep(200); };
  /** Without the mouse, for the sweeps only. */
  const pull = async (edge, from, to) => { cursor = from; panel.act(`resize-${edge}`); cursor = to; panel.act('drag-move'); panel.act('drag-end'); await sleep(120); };
  const wide = async (w) => { const r = lastRect; const e = r.x + r.width; await pull('l', { x: r.x, y: 1010 }, { x: e - w, y: 1010 }); await caughtUp(); };
  /** Nothing cut off or on top of something else; the icon, some words and the outer button always there. */
  const fits = () => js(`(() => { const band = document.querySelector('.band'), R = band.getBoundingClientRect();
    const seen = [...band.children].filter((e) => e.offsetWidth && !e.classList.contains('sr'));
    const b = seen.map((e) => e.getBoundingClientRect()).sort((a, c) => a.left - c.left);
    return { out: seen.filter((e) => { const x = e.getBoundingClientRect(); return x.left < R.left - .5 || x.right > R.right + .5 || x.top < -.5 || x.bottom > innerHeight + .5; }).map((e) => e.id || e.className),
      over: b.some((x, i) => i && x.left < b[i - 1].right - .5), icon: !!document.querySelector('.p-icon').offsetWidth, words: document.getElementById('p-words').clientWidth,
      drop: band.dataset.drop, h: innerHeight, w: innerWidth }; })()`);
  const good = (f) => !f.out.length && !f.over && f.icon && f.words >= 40;
  const T = 'So the first thing I want to cover is the plan for next week.';
  const LONG = `${T} We should finish the review on Monday and send the summary to the team before lunch. After that we can look at the budget, because that is the part everyone keeps asking about. Then on Wednesday we go over the design one more time and decide what ships.`;

  // ── Ctrl+Alt+X ──
  await start();
  check('live: Starting, before the start sound', /Starting/.test(await text()) && (await icon()) === 'recording', await text());
  await shot('x1-starting');
  panel.micReady(); panel.level(0.6); await sleep(80);
  check('then Listening', /Listening/.test(await text()), await text());
  await say('So the first thing I want to cover is', 'the plan');
  check('the words are on the line', lastRect.height === 32 && /cover is the plan$/.test(await text()), await text());
  await shot('x2-speaking');
  inj.setForeground(CHROME); await sleep(350);
  await say(T);
  check('another window: paused by itself, nothing typed there, words counted, words still shown', (await icon()) === 'paused' && !inj.buf('B') && (await fact()) === '5 waiting' && /next week/.test(await text()), `${await icon()} ${await fact()}`);
  await shot('x3-paused');
  inj.setForeground(NOTES); await sleep(350);
  check('back: waiting words typed', inj.buf('A') === T && (await icon()) === 'recording', inj.buf('A'));

  const LONGNAME = { ...CHROME, hwnd: 'L', processName: 'averylongprogramnameindeedhere.exe' };
  await say(LONG);
  for (const [name, fg] of [['live', NOTES], ['paused', CHROME], ['paused, long name', LONGNAME]]) {
    inj.setForeground(fg); await sleep(450);
    for (const w of [200, 240, 340, 420, 560, 900, 1700]) {
      await wide(w > 1500 ? 1536 : w);
      const f = await fits();
      check(`${name} at ${w}`, good(f) && f.h === 32, JSON.stringify(f));
      if ([200, 420, 1700].includes(w) && fg !== LONGNAME) await shot(`w-${name}-${w}`);
    }
  }
  inj.setForeground(NOTES); await wide(900); await sleep(300);
  for (const [lines, h] of [[2, 44], [3, 64]]) {
    await pull('t', { x: 900, y: lastRect.y }, { x: 900, y: 1032 - h }); await caughtUp();
    const seen = await js("(() => { const w = document.getElementById('p-words'); return { h: w.clientHeight, end: w.scrollHeight - w.clientHeight - w.scrollTop }; })()");
    check(`${lines} lines: the same band, taller, newest words in sight`, lastRect.height === h && seen.h <= lines * 20 && seen.end < 2 && good(await fits()), JSON.stringify([lastRect, seen]));
    await shot(`l-${lines}`);
  }
  await drag('.edge[data-edge="t"]', { x: 900, y: lastRect.y }, { x: 900, y: 1031 });
  check('pulled back to one line with the mouse', lastRect.height === 32 && lastRect.y === 1000, JSON.stringify(lastRect));
  const p = await at('#p-words');
  wc().sendInputEvent({ type: 'mouseWheel', ...p, deltaX: 0, deltaY: 120, modifiers: ['control'], canScroll: true }); await sleep(250);
  check('Ctrl + wheel makes the text larger, not the page', (await js("getComputedStyle(document.getElementById('p-words')).fontSize")) === '16px' && wc().getZoomFactor() === 1);
  await click('.p-chip');
  check('its chip puts it back', (await js("getComputedStyle(document.getElementById('p-words')).fontSize")) === '14px');

  await drag('.edge[data-edge="l"]', { x: lastRect.x + 1, y: 1010 }, { x: lastRect.x + 401, y: 1010 });
  check('pulling the end, Stop end fixed', lastRect.width === 500 && lastRect.x === 1036, JSON.stringify(lastRect));
  await drag('.p-icon', { x: 1050, y: 1010 }, { x: 1150, y: 1050 });
  check('dragged into the taskbar it lies there', lastRect.y === 1040 && lastRect.height === 32, JSON.stringify(lastRect));
  await pull('t', { x: 1200, y: 1040 }, { x: 1200, y: 1020 }); await caughtUp();
  check('two lines fit in the taskbar', lastRect.y === 1034 && lastRect.height === 44 && good(await fits()), JSON.stringify(lastRect));
  await shot('t-two-lines');
  await pull('t', { x: 1200, y: 1034 }, { x: 1200, y: 1060 });
  await drag('.p-icon', { x: 1150, y: 1050 }, { x: 1919, y: 500 });
  check('against the right side: a text column of the same parts', lastRect.width === 280 && lastRect.height > 500, JSON.stringify(lastRect));
  inj.setForeground(CHROME); await sleep(350);
  await say(`${LONG} Send it`);
  await shot('c-column-paused');
  await click('#p-here');
  check('"Type in Chrome" sends the waiting words there', inj.buf('B') === 'Send it' && (await icon()) === 'recording', inj.buf('B'));
  await drag('.p-icon', { x: 1650, y: 230 }, { x: 700, y: 500 });
  check('pulled off the side it is the line it was', lastRect.height === 32 && lastRect.width === 500, JSON.stringify(lastRect));
  const placed = lastRect;
  inj.setForeground({ ...NOTES, hwnd: 'C', processName: 'windowsterminal.exe', elevated: true });
  await say(`${LONG} Send it to all three`); await sleep(250);
  check('administrator window: said, not offered', /Terminal runs as administrator/.test(await fact()) && !(await js("!!document.querySelector('#p-here')")), await fact());
  await shot('x4-admin');
  await click('#p-stop');
  check('Stop arrives once; the words stay', stops === 1 && (await icon()) === 'processing' && /all three/.test(await text()), await text());
  await push({ active: false, committed: `${LONG} Send it to all three teams`, tentative: '', seq: 9 });
  check('stopped while paused: waiting words copied, same size', clip === 'to all three teams' && (await fact()) === '4 words copied' && (await icon()) === 'done' && lastRect.width === placed.width && lastRect.height === 32, `${clip} | ${await fact()}`);
  await shot('x5-copied');
  await click('#p-close');
  check('x closes it', !panel.window().isVisible());

  // ── Ctrl+Alt+Z ──
  mouse('mouseLeave', { x: 0, y: 0 }); inj.setForeground(NOTES); nativeTheme.themeSource = 'dark';
  panel.recordStarted(); await sleep(400);
  check('record: the same line in the same place', panel.window().isVisible() && lastRect.x === placed.x && lastRect.y === placed.y && /Starting/.test(await text()), JSON.stringify(lastRect));
  panel.micReady(); panel.level(0.5); await sleep(1300);
  check('Listening, with a clock and Stop, no app', /Listening/.test(await text()) && /^0:0[1-4]$/.test(await fact()) && !(await js("!!document.querySelector('.p-app')")) && good(await fits()), await fact());
  await shot('z1-listening');
  await click('#p-stop');
  check('Stop is the recording\'s own', recordStops === 1);
  panel.signal('processing', undefined, false); await sleep(150);
  check('Transcribing', /Transcribing/.test(await text()) && (await icon()) === 'processing');
  await shot('z2-transcribing');
  panel.recorded('Send the summary to the team before lunch, and move the review to Monday.'); panel.signal('done', undefined, false); await sleep(150);
  check('the words, done', /Monday\.$/.test(await text()) && (await icon()) === 'done');
  await shot('z3-done');
  panel.signal('error', 'Microphone disconnected: recording lost', false); await sleep(150);
  check('a problem is said on the line', /disconnected/.test(await text()) && (await icon()) === 'error');
  await shot('z4-problem');
  await start(); panel.micReady(); panel.level(0.4); await say(T, 'and then we'); await shot('x6-dark');
  check('no errors from the page', errors.length === 0, errors.join(' | '));
  console.log(bad ? `${bad} FAILED` : 'all passed');
  panel.destroy();
  app.exit(bad ? 1 : 0);
}).catch((e) => { console.error(e); app.exit(2); });
