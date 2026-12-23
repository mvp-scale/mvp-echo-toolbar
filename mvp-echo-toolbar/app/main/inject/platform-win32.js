/**
 * Windows platform for live typing: user32 / kernel32 / advapi32 through koffi (N-API, no native build).
 * koffi is loaded lazily by the caller's `loadKoffi`, so non-Windows tests never need it.
 * Not run on a real Windows PC from the Linux dev box: tested against a fake koffi only.
 */
const KEYEVENTF_KEYUP = 0x0002;
const KEYEVENTF_UNICODE = 0x0004;
const INPUT_KEYBOARD = 1;
const VK_BACK = 0x08;
const VK_CONTROL = 0x11;
const VK_V = 0x56;
const MAX_EVENTS_PER_CALL = 64;
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
const TOKEN_QUERY = 0x0008;
const TOKEN_ELEVATION_CLASS = 20;

/**
 * x64 layout of INPUT as koffi sees it. The real struct is {DWORD type; union{MOUSEINPUT,KEYBDINPUT,HARDWAREINPUT}}
 * with the union 8-aligned (its largest member, MOUSEINPUT, is 32 bytes), so the size is 40.
 * Pure: used by a test to pin the layout.
 */
function inputLayout() {
  const fields = [
    ['type', 4], ['_pad0', 4], ['wVk', 2], ['wScan', 2], ['dwFlags', 4], ['time', 4], ['_pad1', 4],
    ['dwExtraInfo', 8], ['_tail', 8],
  ];
  let offset = 0;
  const offsets = {};
  for (const [name, size] of fields) { offsets[name] = offset; offset += size; }
  return { size: offset, offsets };
}

/** Events for a string: one down+up pair per UTF-16 unit (a surrogate pair is two units, each its own pair). */
function unicodeEvents(text) {
  const ev = [];
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i);
    ev.push(key(0, unit, KEYEVENTF_UNICODE), key(0, unit, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP));
  }
  return ev;
}
function key(vk, scan, flags) {
  return { type: INPUT_KEYBOARD, _pad0: 0, wVk: vk, wScan: scan, dwFlags: flags, time: 0, _pad1: 0, dwExtraInfo: 0, _tail: [0, 0, 0, 0, 0, 0, 0, 0] };
}
const vkTap = (vk) => [key(vk, 0, 0), key(vk, 0, KEYEVENTF_KEYUP)];

/** Windows documents sizeof(INPUT) as 40 on x64 (4 + 4 pad + 32 union). Anything else makes SendInput fail with ERROR_INVALID_PARAMETER (87). */
const EXPECTED_INPUT_SIZE = 40;

function createWin32Platform({ loadKoffi, log = () => {} }) {
  let api = null;
  let inputType = null; // defined once per koffi instance: a retry after a failed load must not hit "duplicate type"
  let inputKoffi = null;
  let guiType = null; // GUITHREADINFO, same once-per-koffi rule
  let guiKoffi = null;
  const msg = (e) => (e && e.message) || String(e);

  function load() {
    if (api) return api;
    try {
      const koffi = loadKoffi();
      if (!inputType || inputKoffi !== koffi) {
        inputType = koffi.struct('INPUT', {
          type: 'uint32_t', _pad0: 'uint32_t', wVk: 'uint16_t', wScan: 'uint16_t', dwFlags: 'uint32_t', time: 'uint32_t',
          _pad1: 'uint32_t', dwExtraInfo: 'uintptr_t', _tail: koffi.array('uint8_t', 8),
        });
        inputKoffi = koffi;
      }
      if (!guiType || guiKoffi !== koffi) {
        // x64 GUITHREADINFO: cbSize, flags, six HWNDs, RECT = 72 bytes. Only hwndFocus is read.
        guiType = koffi.struct('GUITHREADINFO', {
          cbSize: 'uint32_t', flags: 'uint32_t', hwndActive: 'uintptr_t', hwndFocus: 'uintptr_t', hwndCapture: 'uintptr_t',
          hwndMenuOwner: 'uintptr_t', hwndMoveSize: 'uintptr_t', hwndCaret: 'uintptr_t',
          rcLeft: 'int32_t', rcTop: 'int32_t', rcRight: 'int32_t', rcBottom: 'int32_t',
        });
        guiKoffi = koffi;
      }
      const inputSize = Number(koffi.sizeof(inputType));
      if (inputSize !== EXPECTED_INPUT_SIZE) throw new Error(`INPUT struct is ${inputSize} bytes, expected ${EXPECTED_INPUT_SIZE}`);
      const user32 = koffi.load('user32.dll');
      const kernel32 = koffi.load('kernel32.dll');
      const advapi32 = koffi.load('advapi32.dll');
      const built = {
        koffi,
        inputSize,
        guiType,
        GetGUIThreadInfo: user32.func('int GetGUIThreadInfo(uint32_t tid, _Inout_ GUITHREADINFO *info)'),
        GetClipboardSequenceNumber: user32.func('uint32_t GetClipboardSequenceNumber()'),
        SendInput: user32.func('unsigned int SendInput(unsigned int n, INPUT *inputs, int cb)'),
        GetAsyncKeyState: user32.func('short GetAsyncKeyState(int vk)'),
        GetForegroundWindow: user32.func('uintptr_t GetForegroundWindow()'),
        GetWindowThreadProcessId: user32.func('uint32_t GetWindowThreadProcessId(uintptr_t hwnd, _Out_ uint32_t *pid)'),
        GetClassNameW: user32.func('int GetClassNameW(uintptr_t hwnd, _Out_ uint16_t *buf, int max)'),
        OpenProcess: kernel32.func('uintptr_t OpenProcess(uint32_t access, int inherit, uint32_t pid)'),
        CloseHandle: kernel32.func('int CloseHandle(uintptr_t h)'),
        QueryFullProcessImageNameW: kernel32.func('int QueryFullProcessImageNameW(uintptr_t h, uint32_t flags, _Out_ uint16_t *buf, _Inout_ uint32_t *size)'),
        GetLastError: kernel32.func('uint32_t GetLastError()'),
        OpenProcessToken: advapi32.func('int OpenProcessToken(uintptr_t h, uint32_t access, _Out_ uintptr_t *token)'),
        GetTokenInformation: advapi32.func('int GetTokenInformation(uintptr_t token, int cls, _Out_ uint32_t *info, uint32_t len, _Out_ uint32_t *ret)'),
      };
      api = built;
      log(`Live typing: win32 input layer loaded, koffi.sizeof(INPUT)=${inputSize}`);
      return api;
    } catch (e) {
      log(`Live typing: win32 input layer failed to load (${msg(e)})`);
      throw e;
    }
  }

  /** Returns {sent, expected, lastError, inputSize}. lastError is GetLastError() right after a short SendInput (0 otherwise). */
  function send(events) {
    const a = load();
    let sent = 0;
    let lastError = 0;
    for (let i = 0; i < events.length; i += MAX_EVENTS_PER_CALL) {
      const batch = events.slice(i, i + MAX_EVENTS_PER_CALL);
      const n = Number(a.SendInput(batch.length, batch, a.inputSize));
      sent += n;
      if (n < batch.length) { lastError = Number(a.GetLastError()); break; } // blocked (UIPI) or a partial insert: stop, report honestly
    }
    return { sent, expected: events.length, lastError, inputSize: a.inputSize };
  }

  const wstr = (u16, len) => String.fromCharCode(...Array.from(u16).slice(0, len));

  function imagePath(a, pid) {
    const h = a.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
    if (!h) return { name: '', file: '', elevated: null, probablyElevated: false, tokenError: 0 };
    try {
      let name = '';
      let file = '';
      const buf = new Uint16Array(1024);
      const size = [1024];
      if (a.QueryFullProcessImageNameW(h, 0, buf, size)) { file = wstr(buf, size[0]); name = file.split('\\').pop().toLowerCase(); }
      let elevated = null;
      let probablyElevated = false;
      let tokenError = 0;
      const tok = [0];
      if (a.OpenProcessToken(h, TOKEN_QUERY, tok) && tok[0]) {
        try {
          const info = new Uint32Array(1);
          const ret = [0];
          if (a.GetTokenInformation(tok[0], TOKEN_ELEVATION_CLASS, info, 4, ret)) elevated = info[0] !== 0;
        } finally { a.CloseHandle(tok[0]); }
      } else {
        // A normal process cannot open the token of an elevated one (assumption A, not verified on Windows):
        // treat it as "probably elevated" so the log and notice can say so. SendInput below is the real test.
        tokenError = Number(a.GetLastError());
        probablyElevated = true;
      }
      return { name, file, elevated, probablyElevated, tokenError };
    } finally { a.CloseHandle(h); }
  }

  /** Class of the control that has keyboard focus in the foreground window's thread ('' when unknown). Never throws. */
  let focusErrorLogged = false;
  function focusClass(a, tid) {
    try {
      const info = { cbSize: Number(a.koffi.sizeof(a.guiType)), flags: 0, hwndActive: 0, hwndFocus: 0, hwndCapture: 0, hwndMenuOwner: 0, hwndMoveSize: 0, hwndCaret: 0, rcLeft: 0, rcTop: 0, rcRight: 0, rcBottom: 0 };
      if (!a.GetGUIThreadInfo(tid, info) || !info.hwndFocus) return '';
      const cls = new Uint16Array(256);
      const len = a.GetClassNameW(info.hwndFocus, cls, 256);
      return len > 0 ? wstr(cls, len) : '';
    } catch (e) {
      if (!focusErrorLogged) { focusErrorLogged = true; log(`Live typing: focus-control class unavailable (${msg(e)})`); }
      return '';
    }
  }

  return {
    name: 'win32',
    clipboardSequence: () => Number(load().GetClipboardSequenceNumber()),
    sendUnicode: (text) => send(unicodeEvents(String(text))),
    sendBackspace(n) {
      const ev = [];
      for (let i = 0; i < n; i++) ev.push(...vkTap(VK_BACK));
      return send(ev);
    },
    sendCtrlV() {
      return send([key(VK_CONTROL, 0, 0), key(VK_V, 0, 0), key(VK_V, 0, KEYEVENTF_KEYUP), key(VK_CONTROL, 0, KEYEVENTF_KEYUP)]);
    },
    sendKeyUp: (vks) => send(vks.map((vk) => key(vk, 0, KEYEVENTF_KEYUP))),
    keysDown() {
      const a = load();
      const down = [];
      for (let vk = 1; vk <= 254; vk++) if (a.GetAsyncKeyState(vk) & 0x8000) down.push(vk);
      return down;
    },
    foreground() {
      const a = load();
      const h = a.GetForegroundWindow();
      if (!h) return { hwnd: '0', pid: 0, processName: '', processPath: '', className: '', focusClassName: '', elevated: null, probablyElevated: false, tokenError: 0 };
      const pid = [0];
      const tid = Number(a.GetWindowThreadProcessId(h, pid));
      const cls = new Uint16Array(256);
      const len = a.GetClassNameW(h, cls, 256);
      const { name, file, elevated, probablyElevated, tokenError } = imagePath(a, pid[0]);
      return { hwnd: BigInt(h).toString(16), pid: pid[0], processName: name, processPath: file, className: wstr(cls, len), focusClassName: focusClass(a, tid), elevated, probablyElevated, tokenError };
    },
  };
}

module.exports = { createWin32Platform, inputLayout, EXPECTED_INPUT_SIZE, unicodeEvents, MAX_EVENTS_PER_CALL, KEYEVENTF_UNICODE, KEYEVENTF_KEYUP };
