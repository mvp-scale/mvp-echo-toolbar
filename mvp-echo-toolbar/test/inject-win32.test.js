const { test } = require('node:test');
const assert = require('node:assert');
const { createWin32Platform, inputLayout, unicodeEvents } = require('../app/main/inject/platform-win32');

test('INPUT layout is 40 bytes on x64, keyboard fields at the union offset', () => {
  const l = inputLayout();
  assert.strictEqual(l.size, 40);
  assert.strictEqual(l.offsets.wVk, 8);
  assert.strictEqual(l.offsets.dwExtraInfo, 24);
});

function fakeKoffi({ accept = (n) => n, down = [], size = 40, lastError = 0, tokenOk = true, structThrowsDuplicate = true, funcFailOnce = null, focusHwnd = 0x5678, focusClass = 'RichEditD2DPT', guiOk = 1, guiThrows = false, seq = 7 } = {}) {
  const calls = [];
  const fn = (name, impl) => (...a) => { calls.push([name, a]); return impl(...a); };
  const defined = new Set();
  let failedFuncs = 0;
  const lib = {
    func: (proto) => {
      const name = /(\w+)\(/.exec(proto)[1];
      if (funcFailOnce && name === funcFailOnce && failedFuncs++ === 0) throw new Error(`cannot find function ${name}`);
      const impl = {
        SendInput: (n) => accept(n),
        GetAsyncKeyState: (vk) => (down.includes(vk) ? -32768 : 0),
        GetLastError: () => lastError,
        GetForegroundWindow: () => 0x1234,
        GetWindowThreadProcessId: (h, pid) => { pid[0] = 77; return 4242; },
        GetGUIThreadInfo: (tid, info) => { if (guiThrows) throw new Error('GetGUIThreadInfo boom'); info.seenTid = tid; info.hwndFocus = focusHwnd; return guiOk; },
        GetClipboardSequenceNumber: () => seq,
        GetClassNameW: (h, buf) => { const name = h === focusHwnd ? focusClass : 'Notepad'; name.split('').forEach((c, i) => { buf[i] = c.charCodeAt(0); }); return name.length; },
        OpenProcess: () => 0x99,
        QueryFullProcessImageNameW: (h, f, buf, sz) => { 'C:\\x\\notepad.exe'.split('').forEach((c, i) => { buf[i] = c.charCodeAt(0); }); sz[0] = 16; return 1; },
        OpenProcessToken: (h, a, tok) => { if (!tokenOk) return 0; tok[0] = 5; return 1; },
        GetTokenInformation: (t, c, info) => { info[0] = 0; return 1; },
      }[name] || (() => 0);
      return fn(name, impl);
    },
  };
  const koffi = {
    struct: (name) => {
      if (structThrowsDuplicate && defined.has(name)) throw new Error(`Duplicate type name '${name}'`);
      defined.add(name);
      return { structName: name };
    },
    sizeof: (t) => (t && t.structName === 'GUITHREADINFO' ? 72 : size),
    array: () => 'arr',
    load: () => lib,
  };
  return { calls, koffi };
}

const sendCalls = (calls) => calls.filter((c) => c[0] === 'SendInput');

test('sendUnicode: surrogate pair = two units, down+up each', () => {
  const { koffi, calls } = fakeKoffi();
  const p = createWin32Platform({ loadKoffi: () => koffi });
  const r = p.sendUnicode('a\u{1F600}');
  assert.deepStrictEqual(r, { sent: 6, expected: 6, lastError: 0, inputSize: 40 });
  const ev = sendCalls(calls)[0][1][1];
  assert.deepStrictEqual(ev.map((e) => [e.wScan, e.dwFlags]), [
    [0x61, 4], [0x61, 6], [0xD83D, 4], [0xD83D, 6], [0xDE00, 4], [0xDE00, 6],
  ]);
  assert.ok(ev.every((e) => e.type === 1 && e.wVk === 0));
});

test('500 chars are chunked at <=64 events per call and reassemble in order', () => {
  const { koffi, calls } = fakeKoffi();
  const p = createWin32Platform({ loadKoffi: () => koffi });
  const text = 'abcdefghij'.repeat(50);
  const r = p.sendUnicode(text);
  assert.deepStrictEqual(r, { sent: 1000, expected: 1000, lastError: 0, inputSize: 40 });
  const sc = sendCalls(calls);
  assert.ok(sc.every((c) => c[1][1].length <= 64));
  const out = sc.flatMap((c) => c[1][1]).filter((e) => e.dwFlags === 4).map((e) => String.fromCharCode(e.wScan)).join('');
  assert.strictEqual(out, text);
  assert.ok(sc.every((c) => c[1][2] === 40));
});

test('blocked SendInput (0 accepted) stops after the first batch and reports it', () => {
  const { koffi, calls } = fakeKoffi({ accept: () => 0, lastError: 5 });
  const p = createWin32Platform({ loadKoffi: () => koffi });
  assert.deepStrictEqual(p.sendUnicode('x'.repeat(100)), { sent: 0, expected: 200, lastError: 5, inputSize: 40 });
  assert.strictEqual(sendCalls(calls).length, 1);
});

test('backspace uses VK_BACK down+up; ctrl+v order', () => {
  const { koffi, calls } = fakeKoffi();
  const p = createWin32Platform({ loadKoffi: () => koffi });
  p.sendBackspace(4);
  const bs = sendCalls(calls)[0][1][1];
  assert.strictEqual(bs.length, 8);
  assert.ok(bs.every((e) => e.wVk === 8 && e.dwFlags === (bs.indexOf(e) % 2 ? 2 : 0)));
  calls.length = 0;
  p.sendCtrlV();
  assert.deepStrictEqual(sendCalls(calls)[0][1][1].map((e) => [e.wVk, e.dwFlags]), [[0x11, 0], [0x56, 0], [0x56, 2], [0x11, 2]]);
});

test('keysDown reads the high bit; koffi is not loaded until used', () => {
  let loaded = 0;
  const { koffi } = fakeKoffi({ down: [0x11, 0xA4] });
  const p = createWin32Platform({ loadKoffi: () => { loaded++; return koffi; } });
  assert.strictEqual(loaded, 0);
  assert.deepStrictEqual(p.keysDown(), [0x11, 0xA4]);
  assert.strictEqual(loaded, 1);
});

test('unicodeEvents is pure', () => {
  assert.strictEqual(unicodeEvents('').length, 0);
});

test('send() returns GetLastError after a short SendInput and the first-use INPUT size', () => {
  const { koffi } = fakeKoffi({ accept: () => 0, lastError: 87 });
  const p = createWin32Platform({ loadKoffi: () => koffi });
  const r = p.sendBackspace(1);
  assert.strictEqual(r.lastError, 87);
  assert.strictEqual(r.inputSize, 40);
});

test('cbSize is koffi.sizeof(INPUT), not a hand-computed number', () => {
  const { koffi, calls } = fakeKoffi({ size: 40 });
  koffi.sizeof = () => 40;
  const p = createWin32Platform({ loadKoffi: () => koffi });
  p.sendBackspace(1);
  assert.strictEqual(sendCalls(calls)[0][1][2], 40);
});

test('load() logs sizeof(INPUT) once and refuses a size other than 40', () => {
  const logs = [];
  const ok = fakeKoffi();
  const p = createWin32Platform({ loadKoffi: () => ok.koffi, log: (s) => logs.push(s) });
  p.sendBackspace(1); p.sendBackspace(1);
  assert.strictEqual(logs.filter((l) => /sizeof\(INPUT\)=40/.test(l)).length, 1);
  const bad = fakeKoffi({ size: 28 });
  const badLogs = [];
  const q = createWin32Platform({ loadKoffi: () => bad.koffi, log: (s) => badLogs.push(s) });
  assert.throws(() => q.sendBackspace(1), /INPUT.*28.*40/);
  assert.ok(badLogs.some((l) => /28/.test(l)));
});

test('a failed load() does not poison a retry with "duplicate type": the real error surfaces, the retry works', () => {
  const { koffi } = fakeKoffi({ funcFailOnce: 'GetClassNameW' });
  const p = createWin32Platform({ loadKoffi: () => koffi });
  assert.throws(() => p.keysDown(), /cannot find function GetClassNameW/);
  assert.deepStrictEqual(p.keysDown(), []); // second attempt: struct defined once, no duplicate error
});

test('foreground(): OpenProcessToken failing marks the window probably elevated (UIPI-relevant), with the error code', () => {
  const { koffi } = fakeKoffi({ tokenOk: false, lastError: 5 });
  const p = createWin32Platform({ loadKoffi: () => koffi });
  const f = p.foreground();
  assert.strictEqual(f.className, 'Notepad');
  assert.strictEqual(f.elevated, null);
  assert.strictEqual(f.probablyElevated, true);
  assert.strictEqual(f.tokenError, 5);
  const ok = createWin32Platform({ loadKoffi: () => fakeKoffi().koffi }).foreground();
  assert.strictEqual(ok.elevated, false);
  assert.strictEqual(ok.probablyElevated, false);
});

test('foreground(): focusClassName comes from GetGUIThreadInfo(hwndFocus) + GetClassNameW, next to the top-level class', () => {
  const { koffi, calls } = fakeKoffi();
  const f = createWin32Platform({ loadKoffi: () => koffi }).foreground();
  assert.strictEqual(f.className, 'Notepad');
  assert.strictEqual(f.focusClassName, 'RichEditD2DPT');
  const gui = calls.find((c) => c[0] === 'GetGUIThreadInfo');
  assert.strictEqual(gui[1][0], 4242, 'asked about the foreground window\'s own thread');
  assert.strictEqual(gui[1][1].cbSize, 72, 'cbSize = koffi.sizeof(GUITHREADINFO)');
});

test('foreground(): no focus window, a failed GetGUIThreadInfo or a throw gives focusClassName "" and still returns the top-level class', () => {
  for (const o of [{ focusHwnd: 0 }, { guiOk: 0 }, { guiThrows: true }]) {
    const logs = [];
    const f = createWin32Platform({ loadKoffi: () => fakeKoffi(o).koffi, log: (l) => logs.push(l) }).foreground();
    assert.strictEqual(f.focusClassName, '', JSON.stringify(o));
    assert.strictEqual(f.className, 'Notepad');
    if (o.guiThrows) assert.ok(logs.some((l) => /focus-control class unavailable/.test(l)));
  }
});

test('clipboardSequence() reads GetClipboardSequenceNumber', () => {
  assert.strictEqual(createWin32Platform({ loadKoffi: () => fakeKoffi({ seq: 99 }).koffi }).clipboardSequence(), 99);
});
