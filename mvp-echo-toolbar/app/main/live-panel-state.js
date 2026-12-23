/**
 * What the live line says, for both keys. Pure: session events, the typer's status and the capture page's signals in, a view
 * out (intent and beats: _review/full-scan/panel-v2/ONE-LINE-PLAN.md). The words live here only while they are on the line,
 * and are never logged.
 *
 *   idle -> live -> finishing -> done -> idle
 *
 * `session`: 'live' (Ctrl+Alt+X: words as they are spoken, typed into an app), 'record' (Ctrl+Alt+Z: the words come at the end)
 * or 'notice' (a key press that could not start: only the reason). `icon` is the toolbar's own icon for the same moment, so
 * the two never disagree: recording, processing, done, error; and paused, which only the line can show.
 */
const MAX_VIEW_CHARS = 3000;
/** Signals that are a problem or a refusal: their text belongs on the line. */
const TROUBLE = new Set(['error', 'failed', 'unavailable', 'loading', 'downloading', 'empty']);
/** The one problem that does not end a recording (state-signal.ts, MIC_MUTED_WAITING). */
const STILL_ON = /^Microphone is muted/;
const NO_PREVIEW = /^No live preview/;

const wordCount = (s) => (s.match(/\S+/g) || []).length;
const words = (n) => `${n} word${n === 1 ? '' : 's'}`;
const clock = (ms) => { const s = Math.max(0, Math.floor(ms / 1000)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };

/** The end of the text, cut at a word, with the position of the typed / not typed border moved along. */
function tail(text, border) {
  if (text.length <= MAX_VIEW_CHARS) return { text, border };
  let from = text.length - MAX_VIEW_CHARS;
  const space = text.indexOf(' ', from);
  if (space !== -1) from = space + 1;
  return { text: text.slice(from), border: Math.max(0, border - from) };
}

function createPanelState() {
  let phase = 'idle';
  let session = 'live';
  let committed = '';
  let tentative = '';
  let heardMic = false;
  let since = null; // when the microphone was first heard (record: the clock on the line)
  let until = null;
  let status = null; // the typer's last look()
  let unknownOnce = false;
  let result = { words: 0, ok: true }; // what happened to the leftover words
  let note = null; // {text, icon}: said in place of the words

  function begin(kind) {
    phase = 'live'; session = kind; committed = ''; tentative = ''; heardMic = false; since = null; until = null; status = null;
    unknownOnce = false; result = { words: 0, ok: true }; note = null;
  }

  // ── live ──
  /** A live:update (validated). -> 'started' | 'ended' | 'changed' | null */
  function update(v) {
    if (v.active) {
      if (v.seq === 0 && !v.committed && !v.tentative) { // only a start reports this, whatever the last session left behind
        const kept = note && NO_PREVIEW.test(note.text) ? note : null;
        begin('live');
        note = kept;
        return 'started';
      }
      if (session !== 'live' || (phase !== 'live' && phase !== 'finishing')) return null; // a late partial never brings it back
      if (v.committed !== committed || v.tentative !== tentative) note = null; // words again: whatever it was, it is over
      committed = v.committed; tentative = v.tentative;
      return 'changed';
    }
    if (session !== 'live' || (phase !== 'live' && phase !== 'finishing')) return null; // a refused start
    if (v.committed) committed = v.committed; // a blank end keeps the settled words
    tentative = '';
    phase = 'finishing';
    return 'ended';
  }

  /** The stop was pressed; the last words are still being decoded. */
  function stopRequested() {
    if (phase !== 'live' || session !== 'live') return false;
    phase = 'finishing';
    return true;
  }

  /** The leftover words are dealt with: `count` of them, on the clipboard or not. */
  function finished({ count = 0, ok = true } = {}) {
    if (session !== 'live' || (phase !== 'finishing' && phase !== 'done')) return false;
    phase = 'done';
    if (!count) status = null; // every word is typed: the last look came before the last of them
    result = { words: count, ok };
    return true;
  }

  function look(s) {
    // Between two windows Windows reports no foreground for a moment: not worth a flash of amber.
    if (s && s.active && s.paused && s.why === 'unknown' && !unknownOnce) { unknownOnce = true; return; }
    if (!s || s.why !== 'unknown') unknownOnce = false;
    // While stopping the typer goes idle: what it had typed still holds.
    if (s && (s.active || phase === 'live')) status = s;
  }

  // ── record ──
  /** Ctrl+Alt+Z started a recording. */
  function recordStarted() { begin('record'); return 'started'; }

  /** The text of a recording: before or after the signal that it was copied. */
  function recorded(text) {
    if (session !== 'record' || (phase !== 'finishing' && phase !== 'done') || typeof text !== 'string') return false;
    committed = text.trim();
    return true;
  }

  /**
   * What the capture page just told the toolbar icon. `baseline`: nothing is happening any more.
   * -> 'started' (the line must appear) | 'ended' (it may leave) | 'changed' | null
   */
  function signal(icon, detail, baseline, now) {
    const running = phase === 'live' || phase === 'finishing';
    if (baseline) {
      if (session !== 'record' || !running) return null;
      phase = 'done'; // the recording was dropped: there is nothing to show
      return 'ended';
    }
    if (session === 'live' && running) {
      if (TROUBLE.has(icon) && detail) note = { text: detail, icon: 'error' };
      else if (icon === 'recording') note = detail && NO_PREVIEW.test(detail) ? { text: detail, icon: 'recording' } : null;
      else return null;
      return 'changed';
    }
    if (session === 'live' && phase === 'done' && (icon === 'processing' || icon === 'done')) return null; // its own tail end
    if (icon === 'recording') {
      if (session !== 'record' || phase !== 'live') return null;
      note = detail ? { text: detail, icon: 'recording' } : null;
      return 'changed';
    }
    if (icon === 'processing') {
      if (session === 'record' && phase === 'finishing') { note = detail ? { text: detail, icon } : null; return 'changed'; }
      const fresh = !(session === 'record' && phase === 'live'); // "Retry last recording"
      if (fresh) begin('record');
      phase = 'finishing'; until = now; note = detail ? { text: detail, icon } : null;
      return fresh ? 'started' : 'changed';
    }
    if (icon === 'done') {
      if (session !== 'record' || !running) return null;
      phase = 'done'; note = null;
      return 'ended';
    }
    if (!TROUBLE.has(icon)) return null;
    const text = detail || (icon === 'empty' ? 'No speech heard' : 'Something went wrong');
    if (session === 'record' && phase === 'live' && STILL_ON.test(text)) { note = { text, icon: 'error' }; return 'changed'; }
    const shown = phase !== 'idle';
    if (!shown) begin('notice');
    phase = 'done';
    note = { text, icon: 'error' };
    return shown ? 'ended' : 'started';
  }

  /** What was said about the other key has been on the line long enough. */
  function asideOver() {
    if (!note || note.icon !== 'recording' || session !== 'record' || phase !== 'live') return false;
    note = null;
    return true;
  }

  // ── both ──
  /** The "talk now" moment, the same one the start sound marks. */
  function micReady(now) {
    if (heardMic || phase !== 'live') return false;
    heardMic = true; since = now;
    return true;
  }

  function leave() { begin('live'); phase = 'idle'; }

  /** The typer is really typing (it may be off by a setting): only then is there a target. */
  const typing = () => session === 'live' && !!(status && status.active);

  function view(now) {
    const typed = typing() ? Math.min(status.typed, committed.length) : committed.length;
    const waiting = wordCount(committed.slice(typed));
    const t = tail(committed, typed);
    const rest = [t.text.slice(t.border).trim(), tentative].filter(Boolean).join(' ');
    const on = phase === 'live';
    const paused = on && typing() && status.paused;
    const leftover = phase === 'done' && session === 'live' ? result.words : 0;
    const elevated = paused && status.front && status.front.elevated ? status.front.name : null;
    const empty = !committed && !tentative;
    const icon = paused ? 'paused' : note ? note.icon : on ? 'recording' : phase === 'finishing' ? 'processing' : !result.ok ? 'error' : 'done';
    // In place of words, until there are some; a problem also replaces words that are already safe.
    const message = note ? note.text
      : !empty ? ''
        : on ? (heardMic ? 'Listening\u2026' : 'Starting\u2026') : phase === 'finishing' ? 'Transcribing\u2026' : '';
    // One short fact beside the words.
    const fact = elevated ? `${elevated} runs as administrator` : paused ? (waiting ? `${waiting} waiting` : 'Paused')
      : leftover ? (result.ok ? `${words(leftover)} copied` : `${words(leftover)} not copied`)
        : session === 'record' && since !== null && phase !== 'done' ? clock((until ?? now) - since) : '';
    return {
      session, on, icon, message, fact,
      typed: t.text.slice(0, t.border).trim(), rest,
      retry: leftover > 0 && !result.ok,
      target: (on || phase === 'finishing') && session === 'live' && status && status.target ? status.target : null,
      front: paused && status.front && status.front.canType ? { name: status.front.name } : null,
      hint: on && !paused && typing() && status.keyHeld ? 'Key held, typing waits' : null,
    };
  }

  return {
    update, stopRequested, finished, look, recordStarted, recorded, signal, asideOver, micReady, leave, view,
    phase: () => phase, session: () => session,
    /** The clock on the line is running. */
    ticking: () => phase === 'live' && session === 'record' && since !== null,
    needsAttention: () => phase === 'done' && session === 'live' && result.words > 0,
    failedCopy: () => phase === 'done' && !result.ok,
    trouble: () => phase === 'done' && !!note,
  };
}

module.exports = { createPanelState, wordCount, MAX_VIEW_CHARS };
