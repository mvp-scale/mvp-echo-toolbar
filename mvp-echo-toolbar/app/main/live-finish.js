/**
 * The end of a live session: settled words that never reached a window go to the clipboard, so nothing said is lost.
 *
 * The capture page copies the whole text a moment later (as after any session). Pasting that would repeat what is
 * already typed, so that one copy is answered with the leftover words instead; the tray popup keeps the whole text.
 * Dictated text is never logged.
 */
const TRIES = 5;
const RETRY_MS = 200;
const { wordCount } = require('./live-panel-state');

/**
 * @param {object} d
 * @param {object}   d.typer      live-typer: takeLeftover()
 * @param {object}   d.clipboard  {writeText, readText}
 * @param {Function} d.onResult   ({count, ok}) count 0 = everything was typed
 * @param {Function} [d.sleep]
 * @param {Function} [d.log]
 */
function createLiveFinish({ typer, clipboard, onResult, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), log = () => {} }) {
  let left = '';
  let full = null; // the session's whole text while its own copy is still to come
  let ending = Promise.resolve();
  let run = 0;

  async function write(text, myRun) {
    for (let i = 0; i < TRIES && myRun === run; i++) {
      if (i) await sleep(RETRY_MS);
      try { clipboard.writeText(text); if (clipboard.readText() === text) return true; } catch (_e) { /* another app holds it */ }
    }
    return false;
  }

  async function copy() {
    const myRun = run;
    const count = wordCount(left);
    const ok = await write(left, myRun);
    if (myRun !== run) return;
    log(`Live: ${count} words were not typed; ${ok ? 'copied' : 'the clipboard refused them'}`);
    onResult({ count, ok });
  }

  return {
    /** A new session: the old leftovers are over. */
    begin() { run++; left = ''; full = null; },
    /** The last report `v` is in; `typed` settles when its words are typed (or were not). */
    end(v, typed) {
      const myRun = ++run;
      ending = (async () => {
        try { await typed; } catch (_e) { /* logged by the caller */ }
        if (myRun !== run) return;
        left = typer.takeLeftover();
        full = null;
        if (!left) { onResult({ count: 0, ok: true }); return; }
        full = v.committed.trim() || null;
        await copy();
      })();
      return ending;
    },
    /** "Try again" on the panel. */
    retry() { if (!left) return Promise.resolve(); ending = copy(); return ending; },
    settled: () => ending,
    /** What the capture page's copy of `text` should really write. */
    textFor(text) {
      if (full === null || typeof text !== 'string' || text.trim() !== full) return text;
      full = null;
      return left;
    },
    /** Quitting mid-session: no time to verify, one write. */
    flushOnQuit() {
      const rest = typer.takeLeftover();
      if (rest) { try { clipboard.writeText(rest); } catch (_e) { /* exiting */ } }
    },
  };
}

module.exports = { createLiveFinish };
