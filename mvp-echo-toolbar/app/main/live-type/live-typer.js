/**
 * Live typer: types COMMITTED words into whatever window has focus. By default NOTHING else is typed:
 * the inline marker (marker.js) is OFF (markerMode 'off', policy 'none' in every window class) because the
 * animated marker garbled text in the maintainer's 3.2.4 run. When a user switches it on (ascii / braille, or a
 * per-class override), it is the last characters on the line and follows the rules below.
 *
 * Rules (all enforced here, tested in test/live-type-*.test.js):
 *  - Marker off (default) = no marker keystroke, no marker Backspace, no residue: the stream is words and spaces only.
 *  - Short sends: a chunk the injector reports short (sent < expected) is retried once, 1 ms per character; still short
 *    -> the session switches to clipboard paste for the rest and the user is told once (lengths only). This cannot see
 *    a receiver that accepted every event and still dropped some (assumption A, not detectable from SendInput counts).
 *  - Append-only. If `committed` no longer extends what was typed, nothing is typed
 *    and a "rewrite skipped" is counted; the user's text is never backspaced.
 *  - The marker is always the LAST thing typed. It is erased with exactly
 *    MARKER_LENGTH Backspaces before each new frame and before words, then redrawn.
 *  - Never injects while a modifier is held (waits first; the injector re-checks).
 *  - Click and key presses do NOT pause or stop typing (3.2.7, from the maintainer's real run: with the marker off
 *    nothing is Backspaced, so there is nothing to protect). The old abort stays behind `settings().abortOnInput`
 *    (config `liveAbortOnInput`, default false).
 *  - Target window (`deps.pinWindow()` true: the live panel is there to show it): the window in front at the hotkey is
 *    the target. While any other window is in front the text is HELD, listening goes on, and it is delivered when the
 *    target is back or when the user moves the target here (`retarget`). Started in our own window, the taskbar or the
 *    desktop there is no target yet: the first real window in front becomes it.
 *  - Words still not typed when a session ends, however it ends, are handed over by `takeLeftover()`.
 *  - Without a panel, follow the focus: committed text goes to whatever window has the foreground, read again for every chunk
 *    (no 'focus' abort). While the foreground is one of OUR windows, elevated, or unreadable, the text is HELD
 *    (the not-yet-typed part of `committed`, bounded to HOLD_MAX_CHARS, oldest dropped first) and delivered in
 *    order when a valid foreground returns. A hold ends with the session: what is left goes to `takeLeftover()`. Lengths only in logs.
 *  - stop() is ONE idempotent function that works from every state: epoch bump, timers cleared, queue dropped,
 *    pending clipboard restore flushed, modifier wait cancelled, nothing held is typed any more; a 400 ms watchdog forces
 *    the same reset if the clean stop hangs. A failure that ends the typer by itself (modifier timeout, elevated
 *    at start, injector error) calls `deps.onFailed(code)` so the caller can end the whole live session.
 *  - An elevated foreground window at START: tell the user once, type nothing, end (`onFailed('elevated')`).
 *  - Password fields cannot be detected from here; the user must not start live
 *    typing with a password field focused (documented in the first-test checklist).
 *  - All work runs through one serial queue; an abort bumps `epoch` so queued
 *    typing is dropped while the cleanup still runs.
 *  - Dictated text is never logged (lengths and counts only).
 *
 * Contract: app/main/inject/contract.js. `sent` from a failed typeText is taken as
 * UTF-16 events (2 per marker character) to decide how many marker characters landed.
 */
const { VK, MODIFIER_VKS, MARKER_LENGTH } = require('../inject/contract');
const { resolveMarkerMode, frame, markerPolicy, ANIMATE_MIN_INTERVAL_MS } = require('./marker');
const { resolveInjectMode } = require('../inject/injector');

const POLL_MS = 50;
/** More than a whole session (590 s) of speech: a pause for another window must not lose words. */
const HOLD_MAX_CHARS = 20000;
const STOP_WATCHDOG_MS = 400;
/** At the end of a session: how long the last words wait for the stop hotkey's modifiers to come up. */
const FINAL_MODIFIER_WAIT_MS = 2000;
const INJECT_QUIET_MS = 40;
const MOUSE_VKS = new Set([0x01, 0x02, 0x04, 0x05, 0x06]);
const MODIFIERS = new Set(MODIFIER_VKS);
// Not counted as a real key press: VK_PACKET (our own injected Unicode events) and VK_PROCESSKEY (IME).
// Whether our own packets ever show as down in GetAsyncKeyState is UNKNOWN (report row 2,
// _review/full-scan/research/live-typing-failure-patterns.md); until a real-PC probe says otherwise they must
// not abort the session. A WH_KEYBOARD_LL hook checking LLKHF_INJECTED is the documented-correct detector.
const IGNORED_VKS = new Set([VK.PACKET, VK.PROCESSKEY]);
const hex = (k) => `0x${k.toString(16).toUpperCase().padStart(2, '0')}`;

const errText = (e) => (e && (e.message || e.code)) || String(e);

/**
 * @param {object} deps
 * @param {object}   deps.injector     per app/main/inject/contract.js
 * @param {Function} [deps.settings]   () -> {markerMode, enabled, markerPolicyOverrides, injectMode}
 * @param {Function} [deps.getLevel]   () -> 0..1 mic level (ascii marker only)
 * @param {Function} [deps.setTimer]   (fn, ms) -> handle
 * @param {Function} [deps.clearTimer]
 * @param {Function} [deps.now]
 * @param {Function} [deps.log]
 * @param {Function} [deps.notify]     (message) user-visible, once per event
 * @param {Function} [deps.isOwn]      (foregroundInfo) -> true when the foreground window belongs to this app
 * @param {Function} [deps.pinWindow]  () -> true: type into the target window only
 * @param {Function} [deps.canTarget]  (foregroundInfo) -> false for the desktop, the taskbar and the like
 * @param {Function} [deps.onFailed]   (code) the typer ended itself (modifier-timeout, elevated, error): end the live session too
 * @param {Function} [deps.onState]    (state) every state change (idle | starting | listening | paused)
 */
function createLiveTyper(deps) {
  const {
    injector,
    settings = () => ({ markerMode: 'off', enabled: true }),
    getLevel = null,
    setTimer = (fn, ms) => setTimeout(fn, ms),
    clearTimer = (h) => clearTimeout(h),
    now = () => Date.now(),
    log = () => {},
    notify = () => {},
    isOwn = () => false,
    pinWindow = () => false,
    canTarget = () => true,
    onFailed = () => {},
    onState = () => {},
    holdMaxChars = HOLD_MAX_CHARS,
    stopWatchdogMs = STOP_WATCHDOG_MS,
  } = deps;
  if (!injector) throw new Error('createLiveTyper: injector is required');

  let state = 'idle'; // idle | starting | listening | paused | draining (stopped, waiting for the final text)  (starting = modifier wait + snapshot, hotkey repeats ignored)
  let epoch = 0;
  let queue = Promise.resolve();
  let timer = null;
  let pollQueued = false;
  let snap = null; // foreground at start; from then on the window typed into
  let pinned = false; // `snap` is the target window (pinWindow only)
  let baseline = new Set();
  let mode = 'off'; // glyph set when drawing: 'ascii' | 'braille'; 'off' = never draw
  let policy = 'none'; // markerPolicy for this session's window
  let injectMode = 'type'; // 'type' | 'paste' for this session (can switch to paste after a short send)
  let pasteSwitched = false;
  let markerOff = true;
  let markerDrawn = 0; // marker characters currently on screen (0 or MARKER_LENGTH)
  let frameIdx = 0;
  let lastFrameAt = 0;
  let lastInjectAt = -Infinity;
  let typedSource = ''; // the `committed` string already typed (without our separators)
  let typedAny = false;
  let midWord = false; // a short send landed inside a word: the rest follows without a space
  let lastCommitted = '';
  let rewrites = 0;
  let clipboardNoticed = false;
  let rewriteSeenLen = -1;
  let abortOnInput = false; // settings().abortOnInput, read at start
  let sessionInjectSetting = 'auto';
  let sessionOverrides = {};
  let holding = false; // true while committed text waits for a valid foreground window
  let heldPeak = 0;

  const enqueue = (fn) => {
    const run = queue.then(fn, fn);
    queue = run.catch(() => {});
    return run;
  };

  // ── injector helpers (all record the time of our own injection) ───────────────
  async function sendBackspaces(n) {
    const r = await injector.backspace(n);
    lastInjectAt = now();
    return r;
  }
  async function sendText(text, opts) {
    const r = await injector.typeText(text, opts);
    lastInjectAt = now();
    return r;
  }

  const sameWindow = async () => {
    try {
      const fg = await injector.foreground();
      return !!fg && !!snap && fg.hwnd === snap.hwnd;
    } catch (_e) { return false; }
  };

  /**
   * The window typing would go to right now: {ok, fg, why}. Not ok when it is ours, elevated, or unreadable
   * (nothing can or should be typed there: the text is held instead).
   */
  async function targetWindow({ anyWindow = false } = {}) {
    const fg = await injector.foreground();
    if (!fg || fg.hwnd === '0' || fg.hwnd === undefined) return { ok: false, fg, why: 'unknown' };
    let own = false;
    try { own = !!isOwn(fg); } catch (_e) { own = false; }
    if (own) return { ok: false, fg, why: 'own-window' };
    if (pinWindow()) {
      if (pinned && !anyWindow && snap && fg.hwnd !== snap.hwnd) return { ok: false, fg, why: 'other-window' };
      if (!canTarget(fg)) return { ok: false, fg, why: 'shell' };
    }
    if (fg.elevated === true) return { ok: false, fg, why: 'elevated' };
    return { ok: true, fg };
  }

  /** The foreground window changed class: pick typing or paste for it (a session forced to paste stays paste). */
  function adaptToWindow(fg) {
    if (!fg || (snap && fg.hwnd === snap.hwnd)) return;
    if (markerDrawn > 0) { log('Live typing: focus moved, marker left in the previous window'); markerDrawn = 0; }
    snap = fg;
    if (pasteSwitched) return;
    const classPolicy = markerPolicy(fg, { overrides: sessionOverrides, markerMode: 'ascii' });
    const want = resolveInjectMode(sessionInjectSetting, classPolicy);
    log(`Live typing: following focus to class=${fg.className || '?'} process=${fg.processName || '?'} injectMode=${want}`);
    if (want !== injectMode) {
      injectMode = want;
      try { injector.beginSession({ mode: injectMode }); } catch (_e) { /* injector gone */ }
      if (injectMode === 'paste') { policy = 'none'; mode = 'off'; markerOff = true; }
    }
  }

  async function modifierHeld() {
    try { return ((await injector.keysDown()) || []).some((k) => MODIFIERS.has(k)); } catch (_e) { return true; }
  }

  function stopTimer() {
    if (timer !== null) { clearTimer(timer); timer = null; }
    pollQueued = false;
  }

  function setState(next, why) {
    const changed = state !== next;
    if (changed) log(`Live typing: state ${state} -> ${next} (${why})`);
    state = next;
    if (changed) { try { onState(next); } catch (_e) { /* a listener must not break typing */ } }
  }

  /** Put the user's clipboard back now (a paste session's pending 4 s restore). Never throws. */
  function flushClipboard() {
    try { if (typeof injector.restoreClipboardNow === 'function') injector.restoreClipboardNow(); } catch (_e) { /* exiting */ }
  }

  function fail(code) { try { onFailed(code); } catch (_e) { /* the caller's problem */ } }

  /** Sync half of an abort: flip state, invalidate queued typing, stop the timer. */
  function markEnded(next, why = 'ended') {
    setState(next, why);
    try { injector.endSession(); } catch (_e) { /* no session to end */ }
    epoch++;
    stopTimer();
    holding = false;
    heldPeak = 0;
  }

  /** Async half: erase the marker only when focus is unchanged. Never throws. */
  async function cleanup(reason) {
    const drawn = markerDrawn;
    if (drawn > 0 && (reason === 'key' || reason === 'click')) {
      // The user's own key or click already reached the app: the caret may have moved or text
      // been typed after the marker, so blind Backspaces would delete THEIR text. Do not erase.
      log('Live typing: aborted by user input, marker not erased (caret may have moved)');
      notify('Live typing paused. A few marker characters may remain where you were typing; delete them by hand.');
      markerDrawn = 0;
      return;
    }
    if (drawn > 0) {
      if (reason !== 'focus' && await sameWindow()) {
        try {
          let r = await sendBackspaces(drawn);
          if (r && r.ok === false && r.code === 'modifier-held') {
            // Backspace with Ctrl held would delete a word: wait for the release, then erase.
            const w = await injector.waitModifiersReleased({ timeoutMs: 3000 });
            r = w && w.ok !== false ? await sendBackspaces(drawn) : w;
          }
          if (r && r.ok === false) {
            log(`Live typing: marker erase failed (${r.code || 'error'})`);
            notify('Live typing left a few marker characters behind; delete them by hand.');
          }
        } catch (e) { log(`Live typing: marker erase threw (${errText(e)})`); }
      } else {
        log('Live typing: focus changed, marker left in the other window');
      }
      markerDrawn = 0;
    }
  }

  /** Abort from inside the queue (no re-enqueue). */
  async function abortNow(reason, next = 'paused', detail = '') {
    if (state === 'idle' && markerDrawn === 0) return;
    log(`Live typing: ${next === 'idle' ? 'stopped' : 'aborted'} (${reason}${detail ? ` ${detail}` : ''}); rewrites skipped ${rewrites}`);
    markEnded(next, reason);
    await cleanup(reason);
  }

  async function eraseMarker() {
    if (markerDrawn === 0) return { ok: true };
    const r = await sendBackspaces(markerDrawn);
    if (r && r.ok !== false) markerDrawn = 0;
    return r || { ok: true };
  }

  async function drawMarker() {
    if (markerOff || policy === 'none' || mode === 'off' || state !== 'listening') return { ok: true };
    const text = frame(mode, frameIdx, getLevel ? getLevel() : undefined);
    frameIdx++;
    lastFrameAt = now();
    markerDrawn = MARKER_LENGTH; // assume landed so a cleanup always erases
    const r = await sendText(text, { marker: true });
    if (!r || r.ok === false) {
      const sent = r && typeof r.sent === 'number' ? Math.ceil(r.sent / 2) : 0;
      markerDrawn = Math.min(MARKER_LENGTH, sent);
      return r || { ok: false, code: 'error' };
    }
    if (r.typed === false) { markerDrawn = 0; markerOff = true; }
    else if (r.method && r.method !== 'unicode') markerOff = true; // never flood paste/clipboard with frames
    return r;
  }

  const failAbort = async (what, r) => {
    const code = (r && r.code) || 'error';
    log(`Live typing: ${what} failed (${code})`);
    if (code === 'blocked') {
      const probably = (r && r.probablyElevated) || (snap && snap.probablyElevated);
      if (probably) log('Live typing: SendInput accepted 0 events and the foreground process token was unreadable: probably elevated');
      notify(probably
        ? 'Live typing was blocked by the focused window (it is probably running as administrator). Nothing was typed.'
        : 'Live typing was blocked by the focused window (it may be running as administrator). Nothing was typed.');
    } else {
      notify(`Live typing stopped: ${(r && r.error) || code}.`);
    }
    await abortNow('error');
    fail(code);
  };

  // ── polling: modifiers, deferred words (hold), marker animation; input aborts only behind abortOnInput ──────
  async function tick(myEpoch) {
    pollQueued = false;
    if (state !== 'listening' || myEpoch !== epoch) return;
    const pending = lastCommitted !== typedSource && lastCommitted.startsWith(typedSource);
    const animate = !markerOff && policy === 'animate' && now() - lastFrameAt >= ANIMATE_MIN_INTERVAL_MS;
    if (!pending && !animate && !abortOnInput) return; // nothing to do: no OS calls
    let keys = [];
    try { keys = await injector.keysDown() || []; } catch (_e) { keys = []; }
    if (state !== 'listening' || myEpoch !== epoch) return;
    if (abortOnInput) {
      const down = new Set(keys);
      for (const k of [...baseline]) if (!down.has(k)) baseline.delete(k); // released: a new press counts
      if (now() - lastInjectAt >= INJECT_QUIET_MS) {
        const real = keys.filter((k) => !baseline.has(k) && !MODIFIERS.has(k) && !IGNORED_VKS.has(k));
        if (real.length) {
          await abortNow(real.some((k) => MOUSE_VKS.has(k)) ? 'click' : 'key', 'paused', real.map(hex).join(','));
          return;
        }
      }
    }
    if (keys.some((k) => MODIFIERS.has(k))) return; // never inject while a modifier is held; try again next poll
    if (pending) { await typeNew(myEpoch); if (state !== 'listening' || myEpoch !== epoch) return; }
    if (!animate) return;
    let t;
    try { t = await targetWindow(); } catch (e) { return failAbort('foreground', { code: 'error', error: errText(e) }); }
    if (state !== 'listening' || myEpoch !== epoch || !t.ok) return;
    if (snap && t.fg.hwnd !== snap.hwnd) return; // the marker lives in the window it was drawn in
    const e = await eraseMarker();
    if (e.ok === false) { await failAbort('marker erase', e); return; }
    const d = await drawMarker();
    if (d.ok === false) await failAbort('marker draw', d);
  }

  function schedule() {
    if (state !== 'listening') return;
    timer = setTimer(() => {
      timer = null;
      if (state !== 'listening') return;
      if (!pollQueued) { pollQueued = true; const e = epoch; enqueue(() => tick(e)); }
      schedule();
    }, POLL_MS);
  }

  // ── public API ────────────────────────────────────────────────────────────────
  /**
   * @param {object} [given] foreground snapshot taken INSIDE the hotkey callback (before the modifier wait,
   *   before any window of ours can have changed focus). Without it the foreground is read after the wait.
   */
  function start(given) {
    const cfg = settings() || {};
    if (cfg.enabled === false) return Promise.resolve({ ok: false, code: 'disabled' });
    if (state === 'listening' || state === 'starting') return Promise.resolve({ ok: true, already: true });
    setState('starting', given ? 'hotkey' : 'start');
    typedSource = lastCommitted; // text from before this press is dropped; words that settle during the wait below are not
    epoch++;
    const myEpoch = epoch;
    return enqueue(async () => {
      if (myEpoch !== epoch) return { ok: false, code: 'aborted' };
      // A stop during the wait cancels it at once (isCancelled is polled by the injector).
      const w = await injector.waitModifiersReleased({ timeoutMs: 3000, isCancelled: () => myEpoch !== epoch });
      if (myEpoch !== epoch) return { ok: false, code: 'aborted' };
      if (!w || w.ok === false) {
        log('Live typing: modifier keys were not released in time');
        notify('Live typing did not start: release Ctrl, Alt, Shift and Win, then press the hotkey again.');
        markEnded('idle', 'modifier-timeout');
        fail('modifier-timeout');
        return { ok: false, code: 'modifier-timeout' };
      }
      snap = given || await injector.foreground();
      pinned = false;
      if (myEpoch !== epoch) return { ok: false, code: 'aborted' };
      abortOnInput = cfg.abortOnInput === true;
      const overrides = cfg.markerPolicyOverrides || {};
      sessionOverrides = overrides;
      sessionInjectSetting = cfg.injectMode || 'auto';
      const setting = resolveMarkerMode(cfg.markerMode, snap);
      policy = markerPolicy(snap, { overrides, markerMode: setting });
      mode = policy === 'none' ? 'off' : (setting === 'off' ? 'ascii' : setting); // an override can switch the marker on for one class
      // The class decides typing vs paste by the class table, whatever the marker setting is.
      const classPolicy = markerPolicy(snap, { overrides, markerMode: 'ascii' });
      injectMode = resolveInjectMode(cfg.injectMode || 'auto', classPolicy);
      pasteSwitched = false;
      log(`Live typing: start class=${(snap && snap.className) || '?'} focusClass=${(snap && snap.focusClassName) || '?'} ` +
        `process=${(snap && snap.processName) || '?'} elevated=${snap ? snap.elevated : '?'} ` +
        `probablyElevated=${!!(snap && snap.probablyElevated)} marker=${mode} markerPolicy=${policy} ` +
        `injectMode=${injectMode} (setting ${cfg.injectMode || 'auto'}) snapshot=${given ? 'hotkey' : 'late'}`);
      let ownStart = false;
      try { ownStart = !!(snap && isOwn(snap)); } catch (_e) { ownStart = false; }
      pinned = !ownStart && !!snap && snap.hwnd !== '0' && snap.hwnd !== undefined && canTarget(snap);
      if (ownStart && policy !== 'none') { policy = 'none'; mode = 'off'; log('Live typing: started in our own window, marker off (words are held until another window has focus)'); }
      if (injectMode === 'paste' && policy !== 'none') { policy = 'none'; mode = 'off'; log('Live typing: paste mode, marker off (marker characters are never pasted)'); }
      if (snap && snap.elevated === true) {
        if (injector.elevationNotice(snap)) {
          notify('The focused window runs as administrator, so MVP-Echo cannot type into it. Run MVP-Echo as administrator or use a normal window.');
        }
        log('Live typing: elevated foreground window, not typing');
        markEnded('idle', 'elevated');
        fail('elevated');
        return { ok: false, code: 'elevated' };
      }
      if (snap && snap.probablyElevated) log('Live typing: foreground process token unreadable, probably elevated; will try typing and report if SendInput is blocked');
      baseline = new Set(await injector.keysDown() || []);
      if (myEpoch !== epoch) return { ok: false, code: 'aborted' };
      injector.beginSession({ mode: injectMode });
      markerOff = policy === 'none';
      markerDrawn = 0;
      frameIdx = 0;
      rewrites = 0;
      typedAny = false;
      lastInjectAt = -Infinity;
      holding = false;
      heldPeak = 0;
      setState('listening', 'session started');
      const d = await drawMarker();
      if (d.ok === false) { await failAbort('marker draw', d); return { ok: false, code: d.code || 'error' }; }
      schedule();
      return { ok: true, mode };
    });
  }

  function onUpdate(v) {
    if (!v || typeof v !== 'object') return Promise.resolve();
    const committed = typeof v.committed === 'string' ? v.committed : '';
    if (!v.active) return finishSession(committed);
    if (committed === '' && lastCommitted !== '') { typedSource = ''; typedAny = false; } // a new session began
    lastCommitted = committed;
    if (state !== 'listening') return Promise.resolve();
    const myEpoch = epoch;
    return enqueue(() => typeNew(myEpoch));
  }

  /** The stop was pressed: keep the session open for the final report only. -> false when nothing is listening. */
  function drain() {
    if (state !== 'listening') return false;
    stopTimer();
    setState('draining', 'stop: waiting for the final text');
    return true;
  }

  /** The session's last report: type what is still missing (same window only), then end. */
  function finishSession(final) {
    if (final) lastCommitted = final; // what is not typed below is what takeLeftover() answers
    if (!final || final === typedSource || (state !== 'listening' && state !== 'draining')) return stop('session-end');
    const myEpoch = epoch;
    return enqueue(async () => {
      try { await typeNew(myEpoch, true); } finally { if (myEpoch === epoch) stop('session-end'); }
    });
  }

  /** Type whatever part of `lastCommitted` is not typed yet. In the queue only. `final`: the session's last words. */
  async function typeNew(myEpoch, final = false) {
    const on = () => myEpoch === epoch && (state === 'listening' || (final && state === 'draining'));
    if (!on()) return;
    const committed = lastCommitted;
    if (committed === typedSource) return;
    if (!committed.startsWith(typedSource)) {
      if (committed.length !== rewriteSeenLen) {
        rewriteSeenLen = committed.length; rewrites++;
        log(`Live typing: committed text was rewritten, nothing typed (skipped ${rewrites})`);
      }
      return;
    }
    let delta = committed.slice(typedSource.length).replace(/^\s+/, '');
    if (!delta) { typedSource = committed; return; }
    let t;
    try { t = await targetWindow(); } catch (e) { await failAbort('foreground', { code: 'error', error: errText(e) }); return; }
    if (!on()) return;
    if (final && (!t.ok || !snap || t.fg.hwnd !== snap.hwnd)) {
      log(`Live typing: window changed or unavailable at the end, last ${delta.length} chars not typed`);
      return;
    }
    if (!t.ok) {
      // Our own window, an elevated one, or none readable: keep the words (bounded, in order) and deliver them later.
      if (delta.length > holdMaxChars) {
        const dropped = delta.length - holdMaxChars;
        typedSource = committed.slice(0, committed.length - holdMaxChars);
        delta = committed.slice(typedSource.length).replace(/^\s+/, '');
        log(`Live typing: hold limit reached, dropped the oldest ${dropped} chars (${holdMaxChars} kept)`);
      }
      if (!holding) { holding = true; log(`Live typing: holding ${delta.length} chars (foreground is ${t.why})`); }
      heldPeak = Math.max(heldPeak, delta.length);
      return;
    }
    adaptToWindow(t.fg);
    pinned = true;
    if (await modifierHeld()) {
      if (!final) return; // retried on the next poll or update; never typed while held
      const w = await injector.waitModifiersReleased({ timeoutMs: FINAL_MODIFIER_WAIT_MS, isCancelled: () => myEpoch !== epoch });
      if (!w || w.ok === false) { log(`Live typing: modifiers still held at the end, last ${delta.length} chars not typed`); return; }
      if (!(await sameWindow())) return;
    }
    if (!on()) return;
    const e = await eraseMarker();
    if (e.ok === false) { await failAbort('marker erase', e); return; }
    if (myEpoch !== epoch) return;
    if (policy === 'static') markerOff = true; // a static marker is drawn once at the start and never again
    const out = (typedAny && !midWord ? ' ' : '') + delta;
    let r = await sendText(out);
    if (r && r.ok === false && r.code === 'partial') r = await recoverShortSend(out, r);
    if (r && r.ok === false && r.code === 'modifier-held') {
      if (r.rest) { typedSource = committed.slice(0, committed.length - r.rest); typedAny = true; midWord = /\S$/.test(typedSource) && !/^\s/.test(committed.slice(typedSource.length)); }
      await drawMarker();
      return;
    }
    if (!r || r.ok === false) { await failAbort('typing', r); return; }
    typedSource = committed;
    typedAny = true;
    midWord = false;
    if (holding) { holding = false; log(`Live typing: hold released, delivered ${delta.length} chars (peak ${heldPeak})`); heldPeak = 0; }
    if (r.typed === false && !clipboardNoticed) {
      clipboardNoticed = true;
      notify(r.fellBackFrom === 'unicode' && r.probablyElevated
        ? 'Live typing could not type into this window (it is probably running as administrator); the text is on the clipboard. Press Ctrl+V.'
        : 'Live typing could not type into this window; the text is on the clipboard. Press Ctrl+V.');
    }
    if (myEpoch !== epoch) return;
    if (!final && !markerOff && now() - lastFrameAt >= ANIMATE_MIN_INTERVAL_MS) { // otherwise the poll redraws it, 2 per second at most
      const d = await drawMarker();
      if (d.ok === false) await failAbort('marker draw', d);
    }
  }

  /**
   * A chunk the injector reported short (sent < expected events): log lengths, retry the remainder once with 1 ms
   * per character; still short -> paste for the rest of the session (one notice). Returns the result of the last send.
   */
  async function recoverShortSend(out, first) {
    const landed = Math.min(out.length, Math.ceil((first.sent || 0) / 2)); // events are 2 per UTF-16 unit; a lone key-down counts
    log(`Live typing: short send, accepted ${first.sent}/${first.expected} events (${landed} of ${out.length} chars); retrying ${out.length - landed} chars paced`);
    let rest = out.slice(landed);
    let r = await sendText(rest, { paced: true });
    if (r && r.ok === false && r.code === 'modifier-held') {
      const w = await injector.waitModifiersReleased({ timeoutMs: 3000 });
      if (w && w.ok !== false) r = await sendText(rest, { paced: true });
    }
    if (r && r.ok === false && r.code === 'modifier-held') return { ...r, rest: rest.length }; // what landed is not typed again
    if (!r || r.ok !== false || r.code !== 'partial') return r; // typed, or a failure the caller already handles
    const landed2 = Math.min(rest.length, Math.ceil((r.sent || 0) / 2));
    rest = rest.slice(landed2);
    pasteSwitched = true;
    injectMode = 'paste';
    policy = 'none'; mode = 'off'; markerOff = true;
    injector.beginSession({ mode: 'paste' });
    log(`Live typing: still short after the paced retry (${landed + landed2} of ${out.length} chars typed); switching this session to paste for the remaining ${rest.length}`);
    notify(`Live typing switched to paste for this session: the window did not accept ${rest.length} of ${out.length} characters typed.`);
    return rest ? sendText(rest) : { ok: true, method: 'paste', typed: true, sent: 0 };
  }

  /**
   * For the panel: is typing going on, into what, and if not, why. Also gives a session without a target its first one.
   * -> {active: false} | {active: true, paused, why, typed: <chars of `committed` typed>, target, front, keyHeld}
   */
  function look() {
    return enqueue(async () => {
      const open = () => state === 'listening' || state === 'draining';
      if (!open()) return { active: false };
      let t;
      try { t = await targetWindow(); } catch (_e) { t = { ok: false, fg: null, why: 'unknown' }; }
      if (!open()) return { active: false };
      if (t.ok && pinWindow() && !pinned) { adaptToWindow(t.fg); pinned = true; }
      const keyHeld = t.ok && lastCommitted !== typedSource && await modifierHeld();
      if (!open()) return { active: false };
      return {
        active: true, paused: !t.ok, why: t.ok ? null : t.why, typed: typedSource.length,
        target: pinned ? snap : null, front: t.ok ? null : t.fg, keyHeld,
      };
    });
  }

  /** "Type in <app>": the window in front becomes the target and gets the waiting words. `hwnd` = the one the user was shown. */
  function retarget(hwnd) {
    const myEpoch = epoch;
    return enqueue(async () => {
      if (state !== 'listening' || myEpoch !== epoch) return { ok: false, code: 'not-listening' };
      let t;
      try { t = await targetWindow({ anyWindow: true }); } catch (e) { return { ok: false, code: 'error', error: errText(e) }; }
      if (state !== 'listening' || myEpoch !== epoch) return { ok: false, code: 'not-listening' };
      if (!t.ok) return { ok: false, code: t.why };
      if (hwnd !== undefined && t.fg.hwnd !== hwnd) return { ok: false, code: 'window-changed' };
      adaptToWindow(t.fg);
      pinned = true;
      typedAny = false; midWord = false; // nothing of ours is in front of the cursor there: no leading space
      await typeNew(myEpoch);
      return { ok: true };
    });
  }

  /** After a session: the settled words that were not typed ('' = none). Answers once. */
  function takeLeftover() {
    const rest = lastCommitted.startsWith(typedSource) ? lastCommitted.slice(typedSource.length).trim() : '';
    typedSource = lastCommitted;
    return rest;
  }

  /** Pause (abortOnInput, error, hotkey in tests): erase the marker if focus is unchanged, then wait for start(). */
  function abort(reason = 'stop') {
    if (reason === 'stop') return stop('stop');
    if (state === 'idle') return Promise.resolve();
    if (state === 'starting' && reason === 'hotkey') {
      // A held hotkey repeats (Electron registers it without MOD_NOREPEAT): not a request to stop.
      log('Live typing: ignored hotkey while starting (held-key repeat)');
      return Promise.resolve();
    }
    log(`Live typing: aborted (${reason}); rewrites skipped ${rewrites}`);
    markEnded('paused', reason);
    return enqueue(() => cleanup(reason));
  }

  /** Last resort when the clean stop hangs: everything reset, nothing awaited. */
  function forceReset() {
    log(`Live typing: stop watchdog fired after ${stopWatchdogMs} ms; forced reset`);
    markerDrawn = 0;
    queue = Promise.resolve();
    if (state !== 'idle') markEnded('idle', 'watchdog');
    else { epoch++; stopTimer(); }
    flushClipboard();
  }

  /**
   * THE stop: idempotent, works from starting, listening, paused and idle. Synchronously: state to idle, epoch bump
   * (queued typing and late decode results become no-ops), timers cleared, modifier wait cancelled (its isCancelled
   * sees the new epoch), nothing held is typed any more, injector session ended, clipboard restore flushed now. Then the
   * marker (if any) is erased on the queue. If that has not finished in `stopWatchdogMs`, forceReset().
   * -> Promise<{forced: boolean}>
   */
  function stop(reason = 'stop') {
    const had = state !== 'idle' || markerDrawn > 0;
    if (had) log(`Live typing: stopped (${reason}); rewrites skipped ${rewrites}`);
    markEnded('idle', reason);
    flushClipboard();
    const clean = enqueue(() => cleanup('stop')).then(() => ({ forced: false }), () => ({ forced: false }));
    return new Promise((resolve) => {
      let done = false;
      const wd = setTimer(() => {
        if (done) return;
        done = true;
        forceReset();
        resolve({ forced: true });
      }, stopWatchdogMs);
      clean.then((r) => { if (done) return; done = true; clearTimer(wd); resolve(r); });
    });
  }

  /** Resolves when everything queued so far (the final words included) has been sent. */
  const settled = () => queue;

  return { start, onUpdate, look, retarget, takeLeftover, drain, settled, abort, stop, state: () => state, held: () => (holding ? Math.max(0, lastCommitted.length - typedSource.length) : 0), _markerDrawn: () => markerDrawn, _session: () => ({ policy, mode, injectMode, pasteSwitched }) };
}

module.exports = { createLiveTyper, POLL_MS, INJECT_QUIET_MS, HOLD_MAX_CHARS, STOP_WATCHDOG_MS, VK };
