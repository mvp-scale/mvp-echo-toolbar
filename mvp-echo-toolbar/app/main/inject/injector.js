/** Injector policy on top of a Platform. See contract.js. Never logs text, lengths only. */
const { MODIFIER_VKS } = require('./contract');

const INJECT_MODES = Object.freeze(['auto', 'type', 'paste']);
/**
 * Setting + marker policy -> 'type' | 'paste'. 'auto' pastes in the window classes where the maintainer's evidence says
 * typing is unreliable (marker policy 'none' for the class itself, i.e. Windows Terminal, Win11 Notepad / RichEdit)
 * and types everywhere else. A class the user overrode to 'animate' types. Pure.
 */
function resolveInjectMode(setting, classPolicy) {
  if (setting === 'type' || setting === 'paste') return setting;
  return classPolicy === 'none' ? 'paste' : 'type';
}

function createInjector({ platform, clipboard, sleep, now = Date.now, log = () => {}, options = {}, setTimer, clearTimer }) {
  const wait = sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const modifierTimeoutMs = options.modifierTimeoutMs ?? 3000;
  const modifierPollMs = options.modifierPollMs ?? 20;
  const mode = options.mode || 'unicode';
  let elevationShown = false;
  const msg = (e) => (e && e.message) || String(e);
  const startTimer = setTimer || ((fn, ms) => { const h = setTimeout(fn, ms); if (h && h.unref) h.unref(); return h; });
  const stopTimer = clearTimer || ((h) => clearTimeout(h));
  const restoreAfterMs = options.restoreAfterMs ?? 4000;
  const pasteSettleMs = options.pasteSettleMs ?? 80;
  const paceMs = options.paceMs ?? 1;

  // Success logging: lengths and the foreground class/process only, never text. The first sends are
  // always logged; after that one in SAMPLE_EVERY, so a long session with a 5 Hz marker cannot flood the log.
  const LOG_FIRST = 40;
  const SAMPLE_EVERY = 25;
  let sends = 0;
  function fgTag() {
    try {
      const f = platform.foreground();
      return `class=${(f && f.className) || '?'} process=${(f && f.processName) || '?'}`;
    } catch (_e) { return 'class=? process=?'; }
  }
  const errTag = (r) => (r && r.lastError ? ` err=${r.lastError}` : '');
  function logSend(kind, r) {
    sends++;
    if (sends > LOG_FIRST && sends % SAMPLE_EVERY !== 0) return;
    log(`inject: ${kind} sent ${r.sent}/${r.expected} ${fgTag()}${errTag(r)}`);
  }

  const held = () => platform.keysDown().filter((vk) => MODIFIER_VKS.includes(vk));

  /** `isCancelled()` (optional) is polled every loop: a stop during the wait returns {ok:false, code:'cancelled'} at once. */
  async function waitModifiersReleased({ timeoutMs = modifierTimeoutMs, isCancelled = null } = {}) {
    const start = now();
    try {
      for (;;) {
        if (isCancelled && isCancelled()) return { ok: false, code: 'cancelled', error: 'wait cancelled' };
        if (held().length === 0) return { ok: true, waitedMs: now() - start };
        if (now() - start >= timeoutMs) return { ok: false, code: 'modifier-timeout', error: 'a modifier key stayed down' };
        await wait(modifierPollMs);
      }
    } catch (e) { return { ok: false, code: 'unsupported', error: msg(e) }; }
  }

  /** Guard shared by every send: refuse while a modifier is down. */
  function guard() {
    try {
      if (held().length) return { ok: false, code: 'modifier-held', error: 'a modifier key is down' };
      return null;
    } catch (e) { return { ok: false, code: 'unsupported', error: msg(e) }; }
  }

  // ── paste sessions: the user's clipboard text is snapshotted once, restored 4 s after the last chunk ──
  let sessionPaste = false;
  let snapshot = null; // {text} while a snapshot is held
  let restoreTimer = null;
  let lastSeq = null; // clipboard sequence number right after OUR last write
  let pasteInFlight = false; // Ctrl+V sent, the target may not have read the clipboard yet
  let restoreWanted = false; // a restore was asked for while a paste was in flight: do it right after the settle

  const seqNow = () => { try { return platform.clipboardSequence ? platform.clipboardSequence() : null; } catch (_e) { return null; } };

  function takeSnapshot() {
    if (snapshot) return; // a restore is still pending from an earlier session: keep the ORIGINAL text, not our chunk
    try { snapshot = { text: String(clipboard.readText() || '') }; log(`inject: clipboard snapshot taken (${snapshot.text.length} chars)`); } catch (_e) { snapshot = { text: null }; }
  }
  function cancelRestore() { if (restoreTimer !== null) { stopTimer(restoreTimer); restoreTimer = null; } }
  function scheduleRestore() {
    cancelRestore();
    restoreTimer = startTimer(() => { restoreTimer = null; restoreClipboardNow(); }, restoreAfterMs);
  }
  /** Put the user's clipboard text back, but only if nothing else changed the clipboard since our last write. */
  function restoreClipboardNow() {
    cancelRestore();
    if (pasteInFlight) { restoreWanted = true; return { restored: false, reason: 'deferred' }; } // never swap the clipboard under a paste
    const snap = snapshot;
    snapshot = null;
    if (!snap || snap.text === null) return { restored: false, reason: 'no-snapshot' };
    const seq = seqNow();
    if (seq === null || lastSeq === null || seq !== lastSeq) {
      log('inject: clipboard changed by something else (or sequence unreadable); not restored');
      return { restored: false, reason: 'changed' };
    }
    try { clipboard.writeText(snap.text); log(`inject: clipboard restored (${snap.text.length} chars)`); return { restored: true }; } catch (e) {
      log(`inject: clipboard restore failed (${msg(e)})`);
      return { restored: false, reason: 'error' };
    }
  }
  /** mode 'paste': committed chunks go by Ctrl+V for this session. 'type' (or nothing): normal typing. */
  function beginSession({ mode = 'type' } = {}) {
    sessionPaste = mode === 'paste';
    if (sessionPaste) { cancelRestore(); takeSnapshot(); }
    log(`inject: session mode=${sessionPaste ? 'paste' : 'type'}`);
    return { mode: sessionPaste ? 'paste' : 'type' };
  }
  /** The session is over; a pending restore still fires 4 s after the last chunk. */
  function endSession() { sessionPaste = false; }

  async function viaClipboard(text, paste, { session = false } = {}) {
    try {
      if (session) { cancelRestore(); takeSnapshot(); }
      clipboard.writeText(text);
      if (clipboard.readText() !== text) return { ok: false, code: 'clipboard-failed', error: 'clipboard write did not stick' };
    } catch (e) { return { ok: false, code: 'clipboard-failed', error: msg(e) }; }
    if (session) lastSeq = seqNow();
    if (!paste) { if (session) cancelRestore(); return { ok: true, method: 'clipboard', typed: false, sent: 0 }; }
    const g = guard(); // a modifier could have gone down meanwhile
    if (g) return g;
    try {
      if (session) pasteInFlight = true;
      const r = platform.sendCtrlV();
      if (r.sent === r.expected) {
        logSend('paste', r);
        if (session) {
          await wait(pasteSettleMs); // let the target read the clipboard before the next chunk overwrites it
          pasteInFlight = false;
          if (restoreWanted) { restoreWanted = false; restoreClipboardNow(); } else scheduleRestore();
        }
        return { ok: true, method: 'paste', typed: true, sent: r.sent, expected: r.expected };
      }
      log(`inject: paste sent ${r.sent}/${r.expected} ${fgTag()}${errTag(r)}; left on clipboard`);
      pasteInFlight = false; restoreWanted = false;
      if (session) cancelRestore(); // the user must be able to press Ctrl+V themselves
      return { ok: true, method: 'clipboard', typed: false, sent: 0, note: 'paste blocked; text left on clipboard' };
    } catch (e) { pasteInFlight = false; restoreWanted = false; if (session) cancelRestore(); return { ok: true, method: 'clipboard', typed: false, sent: 0, note: msg(e) }; }
  }

  /** Paced send: one UTF-16 unit per call, `paceMs` between units (the 1 ms-per-character retry). */
  async function sendPaced(text) {
    let sent = 0;
    let expected = 0;
    let last = null;
    for (let i = 0; i < text.length; i++) {
      const r = platform.sendUnicode(text[i]);
      sent += r.sent; expected += r.expected; last = r;
      if (r.sent !== r.expected) break;
      if (i < text.length - 1) await wait(paceMs);
    }
    return { sent, expected, lastError: last ? last.lastError : 0 };
  }

  /**
   * opts.marker: marker characters. They are ALWAYS typed, never pasted and never put on the clipboard.
   * opts.paced: 1 ms between characters (the retry after a short send).
   */
  async function typeText(text, opts = {}) {
    if (typeof text !== 'string' || text === '') return { ok: true, method: mode === 'unicode' ? 'unicode' : mode, sent: 0 };
    const g = guard();
    if (g) return g;
    const marker = !!(opts && opts.marker);
    if (!marker) {
      if (sessionPaste) return viaClipboard(text, true, { session: true });
      if (mode === 'clipboard') return viaClipboard(text, false);
      if (mode === 'paste') return viaClipboard(text, true);
    }
    let r;
    try { r = opts && opts.paced ? await sendPaced(text) : platform.sendUnicode(text); } catch (e) { return { ok: false, code: 'unsupported', error: msg(e) }; }
    if (r.sent === r.expected) { logSend(opts && opts.paced ? 'unicode-paced' : 'unicode', r); return { ok: true, method: 'unicode', typed: true, sent: r.sent, expected: r.expected }; }
    if (r.sent > 0) {
      // Part of the text went in: a fallback would duplicate it. Say so.
      log(`inject: partial unicode send ${r.sent}/${r.expected} ${fgTag()}${errTag(r)}`);
      return { ok: false, code: 'partial', error: 'only part of the text was accepted', sent: r.sent, expected: r.expected };
    }
    if (marker) return { ok: false, code: 'blocked', error: 'typing blocked', sent: 0, expected: r.expected, probablyElevated: true };
    // SendInput inserting 0 events is how UIPI blocks an elevated target, silently (Microsoft SendInput docs): say so.
    log(`inject: unicode send accepted 0 events (blocked, probably elevated target); falling back to paste ${fgTag()}${errTag(r)}`);
    const fb = await viaClipboard(text, true);
    return fb.ok ? { ...fb, fellBackFrom: 'unicode', probablyElevated: true } : { ok: false, code: 'blocked', error: 'typing blocked and fallback failed', fallbackError: fb.error, probablyElevated: true };
  }

  async function backspace(n) {
    if (!(n > 0)) return { ok: true, sent: 0 };
    const g = guard();
    if (g) return g;
    try {
      const r = platform.sendBackspace(n);
      if (r.sent === r.expected) { logSend('backspace', r); return { ok: true, sent: r.sent }; }
      log(`inject: backspace sent ${r.sent}/${r.expected} ${fgTag()}${errTag(r)}`);
      return { ok: false, code: r.sent ? 'partial' : 'blocked', error: 'backspace not accepted', sent: r.sent, probablyElevated: !r.sent };
    } catch (e) { return { ok: false, code: 'unsupported', error: msg(e) }; }
  }

  return {
    foreground: () => platform.foreground(),
    keysDown: () => platform.keysDown(),
    waitModifiersReleased, typeText, backspace, beginSession, endSession, restoreClipboardNow,
    elevationNotice(info) {
      if (info && info.elevated === true && !elevationShown) { elevationShown = true; return true; }
      return false;
    },
  };
}

module.exports = { createInjector, resolveInjectMode, INJECT_MODES };
