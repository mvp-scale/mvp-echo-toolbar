/** Test doubles for the live typer (lane M): a fake clock and a fake injector with per-window buffers. */
const { MODIFIER_VKS } = require('../../app/main/inject/contract');

const flush = async () => { for (let i = 0; i < 12; i++) await new Promise((r) => setImmediate(r)); };

class FakeClock {
  constructor() { this.t = 1000; this.timers = []; this.nextId = 1; }
  now = () => this.t;
  setTimer = (fn, ms) => { const id = this.nextId++; this.timers.push({ id, at: this.t + ms, fn }); return id; };
  clearTimer = (id) => { this.timers = this.timers.filter((x) => x.id !== id); };
  /** Advance in 10 ms steps, firing due timers and letting queued work settle. */
  async advance(ms) {
    for (let done = 0; done < ms; done += 10) {
      this.t += 10;
      const due = this.timers.filter((x) => x.at <= this.t).sort((a, b) => a.at - b.at);
      this.timers = this.timers.filter((x) => x.at > this.t);
      for (const d of due) d.fn();
      await flush();
    }
  }
}

/**
 * hook(kind, n): called before every injector call (kind = 'foreground'|'keysDown'|'type'|'bs'|'wait'),
 * n = running call index. May change the world (setForeground, pressKeys) or call typer.abort().
 */
function createFakeInjector({ hwnd = 'A' } = {}) {
  // A neutral editor window: markerPolicy 'animate' when a marker is switched on (Notepad/Windows Terminal would be 'none').
  const fg = { hwnd, pid: 1, processName: 'editor.exe', className: 'TestEditorWindow', focusClassName: '', elevated: false };
  const f = {
    fg, keys: new Set(), buffers: {}, stream: [], calls: 0, hook: null, failAt: null, waitFails: false, noticed: false,
    typedInto: [], sessions: [], ended: 0, markerKeystrokes: 0, shortNext: null, pasteSession: false, typeOpts: [],
    cur() { return f.fg.hwnd; },
    buf(h = f.fg.hwnd) { return f.buffers[h] || ''; },
    setForeground(info) { f.fg = { ...f.fg, ...info }; },
    pressKeys(vks) { for (const k of vks) f.keys.add(k); },
    releaseKeys(vks) { for (const k of vks) f.keys.delete(k); },
    _pre(kind) { const n = f.calls++; if (f.hook) f.hook(kind, n); return n; },
    async foreground() { f._pre('foreground'); return { ...f.fg }; },
    async keysDown() { f._pre('keysDown'); return [...f.keys]; },
    async waitModifiersReleased() {
      f._pre('wait');
      return f.waitFails || MODIFIER_VKS.some((k) => f.keys.has(k)) ? { ok: false, code: 'modifier-timeout' } : { ok: true, waitedMs: 0 };
    },
    elevationNotice(info) { if (info.elevated === true && !f.noticed) { f.noticed = true; return true; } return false; },
    beginSession(o) { f.sessions.push(o); f.pasteSession = !!o && o.mode === 'paste'; return o; },
    endSession() { f.ended++; },
    /** shortNext: [{accept: <units of text accepted>}] consumed per typeText call (non-paste); then normal. */
    async typeText(text, opts = {}) {
      const n = f._pre('type');
      f.typeOpts.push({ text, ...opts });
      if (opts.marker) f.markerKeystrokes++;
      if (!f.pasteSession && f.shortNext && f.shortNext.length && !opts.marker) {
        const spec = f.shortNext.shift();
        const units = Math.min(spec.accept, text.length);
        const h = f.fg.hwnd;
        f.buffers[h] = (f.buffers[h] || '') + text.slice(0, units);
        f.stream.push({ op: 'text', text: text.slice(0, units) });
        return { ok: false, code: 'partial', error: 'only part', sent: units * 2, expected: text.length * 2 };
      }
      if (f.pasteSession && !opts.marker) f.stream.push({ op: 'paste', text });
      if (MODIFIER_VKS.some((k) => f.keys.has(k))) return { ok: false, code: 'modifier-held', error: 'held' };
      if (f.failAt === n) return { ok: false, code: 'blocked', error: 'blocked', sent: 0 };
      const h = f.fg.hwnd;
      f.buffers[h] = (f.buffers[h] || '') + text;
      f.typedInto.push(h);
      if (!(f.pasteSession && !opts.marker)) f.stream.push({ op: 'text', text });
      return { ok: true, method: f.pasteSession && !opts.marker ? 'paste' : 'unicode', typed: true, sent: text.length * 2, expected: text.length * 2 };
    },
    async backspace(k) {
      const n = f._pre('bs');
      if (MODIFIER_VKS.some((x) => f.keys.has(x))) return { ok: false, code: 'modifier-held', error: 'held' };
      if (f.failAt === n) return { ok: false, code: 'blocked', error: 'blocked', sent: 0 };
      const h = f.fg.hwnd;
      f.buffers[h] = [...(f.buffers[h] || '')].slice(0, -k).join('');
      f.stream.push({ op: 'bs', n: k });
      return { ok: true, sent: k * 2 };
    },
  };
  return f;
}

module.exports = { FakeClock, createFakeInjector, flush };
