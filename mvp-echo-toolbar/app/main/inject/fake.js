/** A fake injector for tests: records the key stream and models the text field. */
const { createInjector } = require('./injector');

function fakeInjector({ foreground, options = {}, clipboardText = '', log } = {}) {
  let fg = foreground || { hwnd: '1', pid: 1, processName: 'notepad.exe', className: 'Notepad', elevated: false };
  const down = new Set();
  const stream = [];
  let clip = clipboardText;
  let clock = 0;
  let fail = null;
  let releaseAfterPolls = null;
  let clipSeq = 100;
  const timers = [];

  const take = (code) => { const f = fail === code ? code : null; if (f) fail = null; return f; };
  const platform = {
    name: 'fake',
    sendUnicode(text) {
      if (take('throw')) throw new Error('fake platform failure');
      const expected = text.length * 2;
      if (take('blocked')) return { sent: 0, expected };
      if (fail === 'short' && text.length > 1) { // accept only the first half of the units, once
        fail = null;
        const units = Math.floor(text.length / 2);
        stream.push({ op: 'text', text: text.slice(0, units) });
        return { sent: units * 2, expected };
      }
      stream.push({ op: 'text', text });
      return { sent: expected, expected };
    },
    sendBackspace(n) {
      if (take('throw')) throw new Error('fake platform failure');
      if (take('blocked')) return { sent: 0, expected: n * 2 };
      stream.push({ op: 'bs', n });
      return { sent: n * 2, expected: n * 2 };
    },
    sendCtrlV() {
      if (take('blocked-paste')) return { sent: 0, expected: 4 };
      stream.push({ op: 'paste', text: clip });
      return { sent: 4, expected: 4 };
    },
    sendKeyUp(vks) { vks.forEach((v) => down.delete(v)); return { sent: vks.length, expected: vks.length }; },
    keysDown() {
      if (releaseAfterPolls !== null && --releaseAfterPolls < 0) { down.clear(); releaseAfterPolls = null; }
      return [...down];
    },
    foreground: () => ({ ...fg }),
    clipboardSequence: () => clipSeq,
  };
  const clipboard = {
    writeText(s) { if (fail === 'clipboard') { fail = null; throw new Error('clipboard busy'); } clip = s; clipSeq++; },
    readText: () => clip,
  };
  const inj = createInjector({
    platform, clipboard, now: () => clock, sleep: async (ms) => { clock += ms; }, options, log,
    setTimer: (fn, ms) => { const t = { fn, at: clock + ms, id: timers.length + 1 }; timers.push(t); return t.id; },
    clearTimer: (id) => { const i = timers.findIndex((t) => t.id === id); if (i >= 0) timers.splice(i, 1); },
  });
  return Object.assign(inj, {
    stream,
    buffer() {
      let chars = [];
      for (const e of stream) {
        if (e.op === 'bs') chars = chars.slice(0, Math.max(0, chars.length - e.n));
        else chars.push(...Array.from(e.text));
      }
      return chars.join('');
    },
    setForeground(info) { fg = { ...fg, ...info }; },
    pressKeys(vks) { vks.forEach((v) => down.add(v)); },
    releaseKeys(vks) { vks.forEach((v) => down.delete(v)); },
    /** Release all held keys after `n` more keysDown() polls (simulates the user letting go). */
    releaseAfter(n) { releaseAfterPolls = n; },
    /** 'blocked' | 'throw' | 'blocked-paste' | 'clipboard' | 'short': the next matching platform call fails. */
    failNext(code) { fail = code; },
    clipboardText: () => clip,
    /** Another app writes the clipboard (bumps the sequence number). */
    touchClipboard(text) { clip = text; clipSeq++; },
    /** Move the fake clock forward and fire due timers (the clipboard restore). */
    advanceTimers(ms) {
      clock += ms;
      for (const t of timers.filter((x) => x.at <= clock)) { timers.splice(timers.indexOf(t), 1); t.fn(); }
    },
    pendingTimers: () => timers.length,
    platform,
  });
}

module.exports = { fakeInjector };
