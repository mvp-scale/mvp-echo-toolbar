/**
 * Hotkey auto-repeat guard for the live-typing hotkey.
 *
 * Why: Electron registers global shortcuts through Chromium's RegisterHotKey call WITHOUT MOD_NOREPEAT
 * (Chromium global_accelerator_listener_win.cc / singleton_hwnd_hot_key_observer.cc), and Microsoft says
 * MOD_NOREPEAT exists precisely so a held key does not yield repeated hotkey notifications
 * (RegisterHotKey docs). So a held Ctrl+Alt+X calls our handler again and again. Report:
 * _review/full-scan/research/live-typing-failure-patterns.md, row 1.
 *
 * Rule: after a press is accepted, ignore further callbacks until the hotkey's own key was seen
 * released, and never accept two presses closer than `floorMs`. If the key state is unreadable or never
 * reports released (UIPI makes GetAsyncKeyState return 0, or a stuck key), the hold lapses after `maxHoldMs`.
 */

const NAMED_VKS = {
  space: 0x20, tab: 0x09, backspace: 0x08, delete: 0x2E, insert: 0x2D, enter: 0x0D, return: 0x0D,
  escape: 0x1B, esc: 0x1B, home: 0x24, end: 0x23, pageup: 0x21, pagedown: 0x22,
  left: 0x25, up: 0x26, right: 0x27, down: 0x28,
};

/** Windows virtual-key code of the main (non-modifier) key of an Electron accelerator, or null if unknown. */
function acceleratorVk(accelerator) {
  if (typeof accelerator !== 'string' || !accelerator) return null;
  const key = accelerator.split('+').pop().trim().toLowerCase();
  if (/^[a-z]$/.test(key)) return key.toUpperCase().charCodeAt(0);
  if (/^[0-9]$/.test(key)) return key.charCodeAt(0);
  const f = /^f([1-9]|1\d|2[0-4])$/.exec(key);
  if (f) return 0x70 + Number(f[1]) - 1;
  return NAMED_VKS[key] !== undefined ? NAMED_VKS[key] : null;
}

/**
 * @param {object} d
 * @param {Function} d.getVk      () -> VK of the hotkey's own key, or null
 * @param {Function} d.keysDown   () -> number[] | Promise<number[]> (physical key state)
 * @param {Function} d.setTimer   (fn, ms) -> handle
 * @param {Function} d.clearTimer
 * @param {Function} d.now
 */
function createHotkeyGate({ getVk, keysDown, setTimer, clearTimer, now, log = () => {}, floorMs = 150, pollMs = 30, maxHoldMs = 5000 }) {
  let held = false;
  let lastAcceptAt = -Infinity;
  let timer = null;

  function stopWatch() { if (timer !== null) { clearTimer(timer); timer = null; } }

  function watch(vk) {
    stopWatch();
    timer = setTimer(async () => {
      timer = null;
      let down = false;
      try { down = ((await keysDown()) || []).includes(vk); } catch (_e) { down = false; }
      if (!down || now() - lastAcceptAt > maxHoldMs) {
        held = false;
        if (down) log('Live hotkey: key still reported down after the hold limit; accepting presses again');
        return;
      }
      watch(vk);
    }, pollMs);
  }

  /** -> {ok:true} or {ok:false, reason:'held'|'floor'} */
  function accept() {
    if (held) return { ok: false, reason: 'held' };
    if (now() - lastAcceptAt < floorMs) return { ok: false, reason: 'floor' };
    lastAcceptAt = now();
    const vk = getVk();
    if (vk !== null && vk !== undefined) { held = true; watch(vk); }
    return { ok: true };
  }

  /** Forget the hold and the floor (a stop that did not come from this key: a failure, the watchdog). */
  function reset() { stopWatch(); held = false; lastAcceptAt = -Infinity; }

  return { accept, reset, _held: () => held };
}

module.exports = { acceleratorVk, createHotkeyGate };
