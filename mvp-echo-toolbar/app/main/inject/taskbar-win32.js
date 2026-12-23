/**
 * What the live panel needs to know about, and do next to, the Windows taskbar: user32, shell32 and dwmapi through koffi.
 * No hook, no injection, no child window. Every call is best effort: a failure answers null or false, never throws,
 * and the panel then simply stays where Windows puts it. Sources: _review/full-scan/panel-v2/taskbar-*.md.
 * Not run on a real Windows PC from the Linux dev box: tested against a fake only; the signatures are parsed by real koffi.
 */
const SWP = 0x0001 | 0x0002 | 0x0010 | 0x0200; // no size, no move, no activate, no owner z-order
const HWND_TOPMOST = -1;
const GW_HWNDPREV = 3;
const GWL_EXSTYLE = -20;
const WS_EX_TOPMOST = 0x0008;
const ABM_GETSTATE = 4;
const ABS_AUTOHIDE = 1;
const DWMWA_WINDOW_CORNER_PREFERENCE = 33;
const CORNERS = Object.freeze({ square: 1, round: 2, small: 3 });
/** Windows above the taskbar are few (menus, tooltips, us). */
const MAX_WALK = 200;

const SIGNATURES = Object.freeze({
  user32: {
    FindWindowW: 'uintptr_t FindWindowW(str16 cls, str16 title)',
    FindWindowExW: 'uintptr_t FindWindowExW(uintptr_t parent, uintptr_t after, str16 cls, str16 title)',
    GetWindowRect: 'int GetWindowRect(uintptr_t hwnd, _Out_ MVP_RECT *rect)',
    GetWindow: 'uintptr_t GetWindow(uintptr_t hwnd, uint32_t cmd)',
    GetWindowLongPtrW: 'intptr_t GetWindowLongPtrW(uintptr_t hwnd, int index)',
    SetWindowPos: 'int SetWindowPos(uintptr_t hwnd, intptr_t after, int x, int y, int w, int h, uint32_t flags)',
    GetForegroundWindow: 'uintptr_t GetForegroundWindow()',
    GetClassNameW: 'int GetClassNameW(uintptr_t hwnd, _Out_ uint16_t *buf, int max)',
    GetWindowThreadProcessId: 'uint32_t GetWindowThreadProcessId(uintptr_t hwnd, _Out_ uint32_t *pid)',
  },
  shell32: { SHAppBarMessage: 'uintptr_t SHAppBarMessage(uint32_t msg, _Inout_ MVP_APPBARDATA *data)' },
  dwmapi: { DwmSetWindowAttribute: 'int DwmSetWindowAttribute(uintptr_t hwnd, uint32_t attr, _In_ int *value, uint32_t size)' },
});

let typesFor = null; // once per koffi instance
function defineTypes(koffi) {
  if (typesFor === koffi) return;
  koffi.struct('MVP_RECT', { left: 'int32_t', top: 'int32_t', right: 'int32_t', bottom: 'int32_t' });
  koffi.struct('MVP_APPBARDATA', { cbSize: 'uint32_t', hWnd: 'uintptr_t', uCallbackMessage: 'uint32_t', uEdge: 'uint32_t', rc: 'MVP_RECT', lParam: 'intptr_t' });
  typesFor = koffi;
}

function createTaskbar({ platform = process.platform, loadKoffi = () => require('koffi'), log = () => {} } = {}) {
  let api = null;
  let broken = platform !== 'win32';
  const said = new Set();
  const once = (what, e) => { if (!said.has(what)) { said.add(what); log(`Taskbar: ${what} failed (${e && e.message})`); } };

  function load() {
    if (api || broken) return api;
    try {
      const koffi = loadKoffi();
      defineTypes(koffi);
      const built = { cbSize: Number(koffi.sizeof('MVP_APPBARDATA')) };
      for (const [dll, functions] of Object.entries(SIGNATURES)) {
        const lib = koffi.load(`${dll}.dll`);
        for (const [name, signature] of Object.entries(functions)) built[name] = lib.func(signature);
      }
      api = built;
    } catch (e) { broken = true; once('loading', e); }
    return api;
  }
  /** Run with the API, or answer `otherwise`. */
  const call = (what, otherwise, fn) => {
    const a = load();
    if (!a) return otherwise;
    try { return fn(a); } catch (e) { once(what, e); return otherwise; }
  };

  const rectOf = (a, hwnd) => {
    const r = {};
    return hwnd && a.GetWindowRect(hwnd, r) ? { x: r.left, y: r.top, width: r.right - r.left, height: r.bottom - r.top } : null;
  };
  const classOf = (a, hwnd) => {
    const buf = new Uint16Array(128);
    const n = a.GetClassNameW(hwnd, buf, 128);
    return String.fromCharCode(...buf.subarray(0, Math.max(0, n)));
  };
  const centreIn = (r, s) => r && r.x + r.width / 2 >= s.x && r.x + r.width / 2 < s.x + s.width && r.y + r.height / 2 >= s.y && r.y + r.height / 2 < s.y + s.height;

  return {
    available: () => !!load(),
    /** The taskbar on the screen with these PHYSICAL bounds: `{hwnd, rect, trayLeft}` or null. Asked afresh every time: Explorer may restart. */
    find: (screenRect) => call('finding the taskbar', null, (a) => {
      const found = [];
      const main = a.FindWindowW('Shell_TrayWnd', null);
      if (main) found.push(main);
      for (let h = 0, i = 0; i < 16; i++) { h = a.FindWindowExW(0, h, 'Shell_SecondaryTrayWnd', null); if (!h) break; found.push(h); }
      for (const hwnd of found) {
        const rect = rectOf(a, hwnd);
        if (!centreIn(rect, screenRect)) continue;
        const tray = rectOf(a, a.FindWindowExW(hwnd, 0, 'TrayNotifyWnd', null));
        return { hwnd, rect, trayLeft: tray && tray.width > 0 ? tray.x : null };
      }
      return null;
    }),
    autoHide: () => call('asking for auto-hide', false, (a) => (Number(a.SHAppBarMessage(ABM_GETSTATE, { cbSize: a.cbSize, hWnd: 0, uCallbackMessage: 0, uEdge: 0, rc: { left: 0, top: 0, right: 0, bottom: 0 }, lParam: 0 })) & ABS_AUTOHIDE) !== 0),
    /** Is `hwnd` in front of the taskbar? null = cannot tell, or the taskbar itself is not on top just now (then leave it alone). */
    isAbove: (hwnd, taskbar) => call('reading the window order', null, (a) => {
      if (!(Number(a.GetWindowLongPtrW(taskbar, GWL_EXSTYLE)) & WS_EX_TOPMOST)) return null;
      for (let h = a.GetWindow(taskbar, GW_HWNDPREV), i = 0; h && i < MAX_WALK; h = a.GetWindow(h, GW_HWNDPREV), i++) if (BigInt(h) === BigInt(hwnd)) return true;
      return false;
    }),
    /** Put `hwnd` just in front of the taskbar, behind whatever else is in front of it (its menus). */
    raise: (hwnd, taskbar) => call('raising the panel', false, (a) => !!a.SetWindowPos(hwnd, a.GetWindow(taskbar, GW_HWNDPREV) || HWND_TOPMOST, 0, 0, 0, 0, SWP)),
    /** Something full screen in front on this screen (a video, a game, F11)? `isShell` and our own process are not. */
    fullScreen: (screenRect, isShell) => call('looking for full screen', false, (a) => {
      const h = a.GetForegroundWindow();
      const r = rectOf(a, h);
      if (!r || r.x > screenRect.x || r.y > screenRect.y || r.x + r.width < screenRect.x + screenRect.width || r.y + r.height < screenRect.y + screenRect.height) return false;
      const pid = [0];
      a.GetWindowThreadProcessId(h, pid);
      return pid[0] !== process.pid && !isShell({ className: classOf(a, h) });
    }),
    corners: (hwnd, kind) => call('setting the corners', false, (a) => a.DwmSetWindowAttribute(hwnd, DWMWA_WINDOW_CORNER_PREFERENCE, [CORNERS[kind]], 4) === 0),
  };
}

module.exports = { createTaskbar, SIGNATURES, defineTypes };
