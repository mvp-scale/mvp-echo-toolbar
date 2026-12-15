/**
 * The main process's lifecycle decisions, kept free of Electron so each rule can
 * be read and tested on its own. main-simple.js does the doing.
 */

/** Capture-window rebuilds allowed per window of time. */
const MAX_REBUILDS_PER_WINDOW = 3;
const REBUILD_WINDOW_MS = 10 * 60_000;
/** How long a hung capture window may stay hung before --recover-unresponsive acts. */
const UNRESPONSIVE_RECOVERY_MS = 60_000;
/** A quit still running after this is forced. A normal quit takes well under it. */
const QUIT_WATCHDOG_MS = 8000;

/**
 * A budget over time. It replaces a counter that every successful load reset, so
 * a crash that came after the page had loaded could repeat forever (MP-04).
 */
function createRebuildBudget({
  max = MAX_REBUILDS_PER_WINDOW, windowMs = REBUILD_WINDOW_MS, now = Date.now,
} = {}) {
  let taken = [];
  const hasRoom = () => {
    const t = now();
    taken = taken.filter((at) => t - at < windowMs);
    return taken.length < max;
  };
  return {
    hasRoom,
    take() {
      if (!hasRoom()) return false;
      taken.push(now());
      return true;
    },
  };
}

/** What each known app-config.json key must look like. Other keys pass through. */
const APP_CONFIG_RULES = {
  shortcut: (v) => typeof v === 'string' && v.trim() !== '',
  liveShortcut: (v) => typeof v === 'string' && v.trim() !== '',
  micReadinessMode: (v) => v === 'keep-ready' || v === 'release-each',
  micIdleReleaseMs: (v) => Number.isFinite(v) && v > 0,
};

/** @returns {string[]} the known keys in `config` whose values are unusable. */
function invalidConfigKeys(config) {
  return Object.keys(APP_CONFIG_RULES)
    .filter((key) => Object.hasOwn(config, key) && !APP_CONFIG_RULES[key](config[key]));
}

/** Keys of the removed volume/mute control: never read, dropped from a loaded config. */
const LEGACY_SOUND_KEYS = ['soundVolume', 'soundMuted'];

/** Merge over the defaults, dropping unusable values and the retired sound keys. */
function sanitizeAppConfig(parsed, defaults) {
  const config = { ...defaults, ...parsed };
  for (const key of LEGACY_SOUND_KEYS) delete config[key];
  const invalid = invalidConfigKeys(config);
  for (const key of invalid) config[key] = defaults[key];
  return { config, invalid };
}

/**
 * Register `wanted`, or `fallback` if Electron cannot parse it. register() throws
 * on a malformed accelerator, which used to end startup half done (MP-07).
 *
 * A `false` return means the accelerator is valid and taken. That is reported,
 * not worked around: binding a different key than the user's would be a surprise.
 *
 * @returns {{accelerator: string, registered: boolean, rejected: string|null}}
 */
function registerShortcut(register, wanted, fallback, handler) {
  const attempt = (accelerator) => {
    try {
      return { accelerator, registered: !!register(accelerator, handler), rejected: null };
    } catch (error) {
      return { accelerator, registered: false, rejected: error.message };
    }
  };
  const first = attempt(wanted);
  if (!first.rejected || wanted === fallback) return first;
  return { ...attempt(fallback), rejected: first.rejected };
}

const ACCELERATOR_ALIASES = {
  commandorcontrol: 'ctrl', cmdorctrl: 'ctrl', control: 'ctrl', ctrl: 'ctrl',
  option: 'alt', alt: 'alt',
};

/**
 * Do two accelerators name the same keys? Case, order and the CmdOrCtrl /
 * CommandOrControl / Control spellings are ignored (this app is Windows only,
 * where they all mean Ctrl).
 */
function sameAccelerator(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const norm = (value) => {
    const parts = value.split('+').map((p) => p.trim().toLowerCase()).filter(Boolean);
    if (!parts.length) return null;
    const key = parts[parts.length - 1];
    const mods = [...new Set(parts.slice(0, -1).map((m) => ACCELERATOR_ALIASES[m] || m))].sort();
    return `${mods.join('+')}|${ACCELERATOR_ALIASES[key] || key}`;
  };
  const na = norm(a);
  return na !== null && na === norm(b);
}

const LIVE_SAME_AS_DICTATE = 'Off: same as the dictation hotkey';

/**
 * What to do about the live-transcribe shortcut. Pure.
 * `skip` is the user-facing reason when the live key must not be registered at all.
 *
 * @returns {{wanted: string, fallback: string, skip: string|null}}
 */
function liveShortcutPlan(config, dictateAccelerator, defaultLive) {
  const configured = config && typeof config.liveShortcut === 'string' && config.liveShortcut.trim() !== ''
    ? config.liveShortcut : defaultLive;
  return {
    wanted: configured,
    fallback: defaultLive,
    skip: sameAccelerator(configured, dictateAccelerator) ? LIVE_SAME_AS_DICTATE : null,
  };
}

function shortcutDisplayLabel(accelerator) {
  return accelerator
    .replace('CommandOrControl', 'Ctrl')
    .replace('CmdOrCtrl', 'Ctrl');
}

module.exports = {
  MAX_REBUILDS_PER_WINDOW, REBUILD_WINDOW_MS, UNRESPONSIVE_RECOVERY_MS, QUIT_WATCHDOG_MS,
  createRebuildBudget, invalidConfigKeys, sanitizeAppConfig, registerShortcut, shortcutDisplayLabel,
  sameAccelerator, liveShortcutPlan, LIVE_SAME_AS_DICTATE,
};
