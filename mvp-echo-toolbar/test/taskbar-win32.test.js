/** inject/taskbar-win32.js on a fake user32: the window order, which taskbar, full screen. */
const { test, describe } = require('node:test');
const assert = require('node:assert');
const { createTaskbar, SIGNATURES, defineTypes } = require('../app/main/inject/taskbar-win32');

const SCREEN = { x: 0, y: 0, width: 1920, height: 1080 };
/** `order`: window handles from front to back. */
function rig(o = {}) {
  const w = {
    order: [50, 7, 100, 9], topmost: new Set([50, 100]), calls: [], front: 9, autoHide: false,
    cls: { 100: 'Shell_TrayWnd', 200: 'Shell_SecondaryTrayWnd', 9: 'Chrome_WidgetWin_1', 300: 'TrayNotifyWnd' },
    rects: { 100: [0, 1032, 1920, 1080], 200: [1920, 1032, 3840, 1080], 300: [1600, 1032, 1920, 1080], 9: [0, 0, 1920, 1040], 7: [1100, 1040, 1400, 1072] }, ...o,
  };
  const f = {
    FindWindowW: (c) => (c === 'Shell_TrayWnd' && w.rects[100] ? 100 : 0),
    FindWindowExW: (parent, after, c) => (c === 'TrayNotifyWnd' ? (parent === 100 ? 300 : 0) : c === 'Shell_SecondaryTrayWnd' && !after ? 200 : 0),
    GetWindowRect: (h, r) => { const v = w.rects[h]; if (!v) return 0; [r.left, r.top, r.right, r.bottom] = v; return 1; },
    GetWindow: (h) => w.order[w.order.indexOf(h) - 1] || 0,
    GetWindowLongPtrW: (h) => (w.topmost.has(h) ? 8 : 0),
    SetWindowPos: (h, after, x, y, ww, hh, flags) => { w.calls.push(['pos', h, after, flags]); w.order = w.order.filter((k) => k !== h); w.order.splice(after === -1 ? 0 : w.order.indexOf(after) + 1, 0, h); return 1; },
    GetForegroundWindow: () => w.front,
    GetClassNameW: (h, buf) => { const s = w.cls[h] || ''; for (let i = 0; i < s.length; i++) buf[i] = s.charCodeAt(i); return s.length; },
    GetWindowThreadProcessId: (h, pid) => { pid[0] = h === 7 ? process.pid : 1; return 1; },
    SHAppBarMessage: () => (w.autoHide ? 3 : 2), DwmSetWindowAttribute: (h, a, v) => { w.calls.push(['corner', v[0]]); return 0; },
  };
  const koffi = { struct() {}, sizeof: () => 48, load: () => ({ func: (sig) => f[/(\w+)\(/.exec(sig)[1]] }) };
  return { w, bar: createTaskbar({ platform: 'win32', loadKoffi: () => koffi }) };
}

describe('window order', () => {
  test('in front, behind, and not judged while the taskbar itself is not on top', () => {
    const { w, bar } = rig();
    assert.strictEqual(bar.isAbove(7, 100), true);
    w.order = [50, 100, 7, 9];
    assert.strictEqual(bar.isAbove(7, 100), false);
    w.topmost.delete(100);
    assert.strictEqual(bar.isAbove(7, 100), null);
  });
  test('raising goes just in front of the taskbar: its menu stays in front of us; nothing is moved, sized or activated', () => {
    const { w, bar } = rig({ order: [50, 100, 7, 9] });
    bar.raise(7, 100);
    assert.deepStrictEqual(w.order, [50, 7, 100, 9]);
    assert.strictEqual(w.calls[0][3], 0x0213);
    const alone = rig({ order: [100, 7] }); alone.bar.raise(7, 100);
    assert.deepStrictEqual(alone.w.order, [7, 100]);
  });
});

test('the taskbar of the asked screen, with where its tray starts', () => {
  const { bar } = rig();
  assert.deepStrictEqual(bar.find(SCREEN), { hwnd: 100, rect: { x: 0, y: 1032, width: 1920, height: 48 }, trayLeft: 1600 });
  assert.deepStrictEqual(bar.find({ ...SCREEN, x: 1920 }).hwnd, 200);
  assert.strictEqual(bar.find({ ...SCREEN, x: 9000 }), null);
});

test('full screen: covers the whole screen, and is neither the desktop nor us; a maximised window is not', () => {
  const shell = (f) => f.className === 'Progman';
  const { w, bar } = rig();
  assert.strictEqual(bar.fullScreen(SCREEN, shell), false);
  w.rects[9] = [0, 0, 1920, 1080]; assert.strictEqual(bar.fullScreen(SCREEN, shell), true);
  w.cls[9] = 'Progman'; assert.strictEqual(bar.fullScreen(SCREEN, shell), false);
  w.front = 7; w.rects[7] = [0, 0, 1920, 1080]; assert.strictEqual(bar.fullScreen(SCREEN, shell), false);
});

test('auto-hide, corners', () => {
  const { w, bar } = rig({ autoHide: true });
  assert.strictEqual(bar.autoHide(), true); assert.strictEqual(rig().bar.autoHide(), false);
  bar.corners(7, 'square');
  assert.deepStrictEqual(w.calls, [['corner', 1]]);
});

test('without Windows, or when user32 will not load, every answer is harmless and said once', () => {
  const logs = [];
  for (const bar of [createTaskbar({ platform: 'linux' }), createTaskbar({ platform: 'win32', loadKoffi: () => { throw new Error('no'); }, log: (s) => logs.push(s) })]) {
    assert.deepStrictEqual([bar.available(), bar.find(SCREEN), bar.autoHide(), bar.isAbove(1, 2), bar.raise(1, 2), bar.fullScreen(SCREEN, () => false)],
      [false, null, false, null, false, false]);
  }
  assert.strictEqual(logs.length, 1);
});

test('the signatures are valid for the real koffi, and APPBARDATA is 48 bytes on x64', () => {
  const koffi = require('koffi');
  defineTypes(koffi);
  assert.strictEqual(koffi.sizeof('MVP_APPBARDATA'), 48);
  for (const lib of Object.values(SIGNATURES)) for (const s of Object.values(lib)) assert.doesNotThrow(() => koffi.proto(s), s);
});
