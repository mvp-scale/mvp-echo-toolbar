/**
 * One owner of "is live typing on, and how does it end" (3.2.7).
 *
 * The maintainer's real 3.2.6 run (debug.log 12:55-12:56) showed the failure this replaces: the typer paused on a
 * click, the renderer session kept the mic open for 48 s, and each Ctrl+Alt+X press was routed to "resume typing"
 * instead of stop. Rules now:
 *  - The live hotkey ALWAYS means stop when any live session exists: renderer session open (or being opened), or the
 *    typer in any state but idle. There is no resume path.
 *  - stop() is idempotent and safe from every state. It does, in this order and each step guarded: typer.stop()
 *    (epoch bump, timers, queue, clipboard restore, modifier wait, hold buffer: live-typer.js, with its own 400 ms
 *    watchdog), tell the renderer to end the session (which releases the mic), reset the hotkey gate (when the
 *    stop did not come from the hotkey itself: a held key must keep being ignored), reset liveActive, tray, cue.
 *  - A typer that cannot start or dies by itself (`onFailed`) ends the renderer session too: never listening with
 *    nothing typing.
 *  - While a stopped renderer session is still finishing (its final decode), a press just repeats the stop: a new
 *    session never starts over the old one.
 *  - A hotkey stop (or the panel's Stop button) of a listening session DRAINS: the typer waits (at most FINISHING_MS) for the final report and
 *    types the rest into the unchanged target window. A second press, any other stop or the lapse ends the wait.
 *  - A start the capture window refuses (`active:false`) or never answers ends the typer as well.
 *
 * Every effect is injected; tests use fakes. Dictated text never passes through here.
 */

const START_PENDING_MS = 8000; // a start the renderer never answered (refused, busy) stops counting as a session
const FINISHING_MS = 5000; // how long the last words may still be typed into the window after a stop
const LATE_MS = 180000; // a slow model may still be on the last sentence: until its report comes, no new session may start over it

/**
 * @param {object} d
 * @param {object}   d.typer          live-typer: stop(reason), state()
 * @param {Function} d.sendStop       () tell the capture window to end its live session (and release the mic)
 * @param {Function} [d.setLiveActive] (bool) false: a stop was asked for (the line on screen says so)
 * @param {object}   [d.gate]         hotkey gate: reset()
 * @param {Function} [d.setTimer]
 * @param {Function} [d.clearTimer]
 * @param {Function} [d.setTyping]    (bool) tray: "live typing ON"
 * @param {Function} [d.log]
 */
function createLiveControl(d) {
  const {
    typer, sendStop,
    setLiveActive = () => {},
    gate = null,
    setTimer = (fn, ms) => setTimeout(fn, ms),
    clearTimer = (h) => clearTimeout(h),
    setTyping = () => {},
    log = () => {},
  } = d;
  if (!typer) throw new Error('createLiveControl: typer is required');

  let rendererOpen = false; // a start was requested or the renderer reported active
  let confirmed = false; // the renderer reported `active: true` at least once
  let timer = null;
  let stopping = null; // the stop in progress, so a repeat joins it

  let draining = null; // the answer stop() gave, while the typer waits for the final report

  const clear = () => { if (timer !== null) { clearTimer(timer); timer = null; } };
  const arm = (ms, why) => {
    clear();
    timer = setTimer(() => {
      timer = null;
      if (draining) {
        draining = null;
        log('Live: no final report in time; the rest is not typed');
        typer.stop('drain-timeout');
        arm(LATE_MS, 'late');
        return;
      }
      if (rendererOpen && !confirmed) { stop('start-unanswered'); return; }
      if (rendererOpen && why !== 'late') { arm(LATE_MS, 'late'); return; } // still decoding: its words are to come
      if (rendererOpen) { log('Live: no end report from the capture window; treating the session as over'); }
      rendererOpen = false; confirmed = false;
    }, ms);
  };

  /** True while any part of a live session exists. */
  function exists() { return rendererOpen || typer.state() !== 'idle'; }

  /** A start press went to the capture window. */
  function requestStart() {
    rendererOpen = true; confirmed = false;
    arm(START_PENDING_MS, 'start not answered');
  }

  /** The hotkey start: the renderer has yet to answer, the typer (unless typing is off) starts now. */
  function start(snap, typing = true) {
    requestStart();
    if (!typing) return Promise.resolve({ ok: false, code: 'disabled' });
    return typer.start(snap).catch((e) => { log(`Live typing could not start: ${e && e.message}`); return onTyperFailed('error'); });
  }

  /** Every `live:update` the capture window sends (validated). */
  function onRendererUpdate(v) {
    if (!v || typeof v !== 'object') return;
    if (v.active) {
      if (draining) return; // chunks still in flight: the finishing timeout keeps running
      rendererOpen = true; confirmed = true; clear(); return;
    }
    draining = null; // the typer gets this same report next and types the rest
    rendererOpen = false; confirmed = false; clear();
  }

  /** The capture window is gone: whatever session it held is over. */
  function rendererLost() { draining = null; rendererOpen = false; confirmed = false; clear(); }

  /**
   * End live typing and the renderer session. Idempotent. -> Promise<{forced: boolean}>
   * @param {string} reason 'hotkey' | 'typer-<code>' | 'tray' | ...
   */
  function stop(reason = 'stop') {
    if (draining) {
      const answered = draining;
      draining = null;
      log(`Live: stop (${reason}) while waiting for the final text; the rest is not typed`);
      typer.stop(reason);
      return answered;
    }
    if (stopping) { log(`Live: stop requested again (${reason}) while stopping`); return stopping; }
    const typerState = typer.state();
    log(`Live: stop (${reason}); typer=${typerState} renderer=${rendererOpen ? (confirmed ? 'active' : 'starting') : 'none'}`);
    if ((reason === 'hotkey' || reason === 'panel') && confirmed && typer.drain()) {
      try { sendStop(); } catch (e) { log(`Live: could not tell the capture window to stop (${e && e.message})`); }
      arm(FINISHING_MS, 'final decode');
      try { setLiveActive(false); } catch (_e) { /* popup gone */ }
      try { setTyping(false); } catch (_e) { /* tray gone */ }
      draining = Promise.resolve({ forced: false });
      return draining;
    }
    let p;
    try { p = Promise.resolve(typer.stop(reason)); } catch (e) { log(`Live: typer stop threw (${e && e.message})`); p = Promise.resolve({ forced: true }); }
    if (rendererOpen) {
      try { sendStop(); } catch (e) { log(`Live: could not tell the capture window to stop (${e && e.message})`); }
      if (confirmed) arm(FINISHING_MS, 'final decode'); // its final decode runs on; do not start over it
      else { rendererOpen = false; clear(); }
    }
    try { setLiveActive(false); } catch (_e) { /* popup gone */ }
    if (gate && reason !== 'hotkey') { try { gate.reset(); } catch (_e) { /* ok */ } }
    try { setTyping(false); } catch (_e) { /* tray gone */ }
    stopping = p.catch(() => ({ forced: true })).then((r) => { stopping = null; return r; });
    return stopping;
  }

  /** What a typer-side failure does: end the whole session (renderer included) and say so. */
  function onTyperFailed(code) {
    log(`Live: typing cannot continue (${code}); ending the live session`);
    return stop(`typer-${code}`);
  }

  return { exists, start, requestStart, onRendererUpdate, rendererLost, stop, onTyperFailed, _renderer: () => ({ rendererOpen, confirmed }) };
}

module.exports = { createLiveControl, START_PENDING_MS, FINISHING_MS, LATE_MS };
