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
  micReadinessMode: (v) => v === 'keep-ready' || v === 'release-each',
  micIdleReleaseMs: (v) => Number.isFinite(v) && v > 0,
  soundVolume: (v) => Number.isFinite(v) && v >= 0 && v <= 100,
  soundMuted: (v) => typeof v === 'boolean',
};

/** @returns {string[]} the known keys in `config` whose values are unusable. */
function invalidConfigKeys(config) {
  return Object.keys(APP_CONFIG_RULES)
    .filter((key) => Object.hasOwn(config, key) && !APP_CONFIG_RULES[key](config[key]));
}

/** Merge over the defaults, dropping unusable values. */
function sanitizeAppConfig(parsed, defaults) {
  const config = { ...defaults, ...parsed };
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

function shortcutDisplayLabel(accelerator) {
  return accelerator
    .replace('CommandOrControl', 'Ctrl')
    .replace('CmdOrCtrl', 'Ctrl');
}

module.exports = {
  MAX_REBUILDS_PER_WINDOW, REBUILD_WINDOW_MS, UNRESPONSIVE_RECOVERY_MS, QUIT_WATCHDOG_MS,
  createRebuildBudget, invalidConfigKeys, sanitizeAppConfig, registerShortcut, shortcutDisplayLabel,
};
