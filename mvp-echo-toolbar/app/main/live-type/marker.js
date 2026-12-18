/**
 * The inline "listening" marker: pure frames and policy, no I/O.
 *
 * The marker is OFF by default (markerMode 'off', policy 'none' for every window class): the maintainer's
 * 3.2.4 Notepad run garbled text while it was animating, so by default nothing marker-like is typed, erased or
 * redrawn anywhere. The code stays behind an explicit setting ('ascii' or 'braille') and a per-class override map.
 *
 * ASCII: a 4-character dot level meter over ' .:!|' (fixed width 4). Braille: a 4-character window sliding over a
 * 15-step oscilloscope pattern. Every frame is exactly MARKER_LENGTH characters, so erasing is exactly
 * MARKER_LENGTH Backspace keys.
 */
const { MARKER_LENGTH, FRAME_INTERVAL_MS } = require('../inject/contract');

const BRAILLE_PATTERN = '\u2840\u2844\u2846\u2847\u28C7\u28E7\u28F7\u28FF\u28F7\u28E7\u28C7\u2847\u2846\u2844\u2840';
const ASCII_LEVELS = ' .:!|';
/** Braille block, used by tests and callers to recognise marker characters. */
const BRAILLE_RE = /[\u2800-\u28FF]/;

/** Frame `i` of the braille animation: window of MARKER_LENGTH over the pattern, wrapping. */
function brailleFrame(i) {
  const n = BRAILLE_PATTERN.length;
  let out = '';
  for (let k = 0; k < MARKER_LENGTH; k++) out += BRAILLE_PATTERN[(((i + k) % n) + n) % n];
  return out;
}

/** Number of distinct braille frames before the animation repeats. */
const BRAILLE_FRAMES = BRAILLE_PATTERN.length;

/** Dot level meter: `level` 0..1 fills the 4 cells left to right with ' .:!|'. */
function asciiFrame(level) {
  const l = Number.isFinite(level) ? Math.min(1, Math.max(0, level)) : 0;
  const steps = ASCII_LEVELS.length - 1;
  let out = '';
  for (let k = 0; k < MARKER_LENGTH; k++) {
    const s = Math.min(steps, Math.max(0, Math.round(l * MARKER_LENGTH * steps - k * steps)));
    out += ASCII_LEVELS[s];
  }
  return out;
}

/** Level used when the mic level is unknown: a triangle wave over the braille cycle. */
function pulseLevel(i) {
  const n = BRAILLE_FRAMES;
  const p = ((i % n) + n) % n;
  const half = (n - 1) / 2;
  return p <= half ? p / half : (n - 1 - p) / half;
}

/**
 * The glyph set for a setting value: 'braille' -> braille, anything else that draws -> ascii. 'off' (the default,
 * and the legacy value 'auto') -> 'off'. A per-class override that switches the marker on while the setting is 'off'
 * draws ascii (see liveTyper). The window is accepted for compatibility and does not matter any more.
 */
function resolveMarkerMode(mode, _fg) {
  if (mode === 'braille') return 'braille';
  if (mode === 'ascii') return 'ascii';
  return 'off';
}

// ── per-class animation policy ──────────────────────────────────────────────────────
const POLICIES = Object.freeze(['animate', 'static', 'none']);
const POLICY_RANK = { animate: 0, static: 1, none: 2 };
/**
 * Data, not code: what a window class (the focus control's class, the top-level class, or the process) does when the
 * marker is switched on. 'none' = no marker typed at all. These are the classes the maintainer's evidence names:
 * Windows Terminal (CASCADIA_HOSTING_WINDOW_CLASS) and Win11 Notepad (RichEditD2DPT / notepad.exe) never get a marker;
 * legacy console and Chrome/Edge fields may animate. Anything else not listed: DEFAULT_POLICY.
 */
const MARKER_POLICY_TABLE = Object.freeze({
  classes: Object.freeze({
    CASCADIA_HOSTING_WINDOW_CLASS: 'none',
    RichEditD2DPT: 'none',
    ConsoleWindowClass: 'animate',
    Chrome_WidgetWin_1: 'animate',
    Chrome_RenderWidgetHostHWND: 'animate',
  }),
  processes: Object.freeze({ 'notepad.exe': 'none' }),
  /** Any class starting with this (case-insensitive) is a RichEdit-family control. */
  nonePrefixes: Object.freeze(['richedit']),
  DEFAULT_POLICY: 'animate',
});
/** Marker redraws per second at most, and Backspaces per redraw at most, when the policy is 'animate'. */
const ANIMATE_MIN_INTERVAL_MS = FRAME_INTERVAL_MS; // 500 ms
const MAX_BACKSPACES_PER_REDRAW = MARKER_LENGTH; // 4

const lc = (v) => (typeof v === 'string' ? v.toLowerCase() : '');
const validPolicy = (v) => POLICIES.includes(v);
function lookup(map, key) {
  if (!map || !key) return undefined;
  const k = lc(key);
  for (const name of Object.keys(map)) if (lc(name) === k && validPolicy(map[name])) return map[name];
  return undefined;
}

/**
 * The marker policy for a foreground snapshot: 'animate' | 'static' | 'none'. Pure.
 * @param {object} fg  {className, focusClassName, processName}
 * @param {object} [opts]
 * @param {object} [opts.overrides]   user map {className-or-process: policy}; an override on the focus class, then the
 *                                    top-level class, then the process always wins (the user asked for it)
 * @param {string} [opts.markerMode]  'off' (default) | 'ascii' | 'braille' | legacy 'auto'. 'off' means 'none' for
 *                                    every class unless an override says otherwise.
 */
function markerPolicy(fg, opts = {}) {
  const { overrides = {}, markerMode = 'off' } = opts || {};
  const cls = fg && fg.className;
  const focus = fg && fg.focusClassName;
  const proc = fg && fg.processName;
  for (const key of [focus, cls, proc]) {
    const o = lookup(overrides, key);
    if (o) return o;
  }
  if (resolveMarkerMode(markerMode) === 'off') return 'none';
  const T = MARKER_POLICY_TABLE;
  const hits = [];
  for (const c of [focus, cls]) {
    const v = lookup(T.classes, c);
    if (v) hits.push(v);
    if (c && T.nonePrefixes.some((p) => lc(c).startsWith(p))) hits.push('none');
  }
  const pv = lookup(T.processes, proc);
  if (pv) hits.push(pv);
  if (!hits.length) return T.DEFAULT_POLICY;
  return hits.reduce((a, b) => (POLICY_RANK[b] > POLICY_RANK[a] ? b : a));
}

/** The marker text for frame `i`. `level` (0..1) only matters in ascii mode. */
function frame(mode, i, level) {
  if (mode === 'ascii') return asciiFrame(level === undefined ? pulseLevel(i) : level);
  return brailleFrame(i);
}

module.exports = {
  BRAILLE_PATTERN, ASCII_LEVELS, BRAILLE_RE, BRAILLE_FRAMES, MARKER_LENGTH, FRAME_INTERVAL_MS,
  brailleFrame, asciiFrame, pulseLevel, resolveMarkerMode, frame,
  POLICIES, MARKER_POLICY_TABLE, ANIMATE_MIN_INTERVAL_MS, MAX_BACKSPACES_PER_REDRAW, markerPolicy,
};
