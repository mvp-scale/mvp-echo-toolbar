const fs = require('fs');
const path = require('path');
const os = require('os');

const logPath = path.join(os.tmpdir(), 'mvp-echo-toolbar-debug.log');
const MAX_LOG_BYTES = 5 * 1024 * 1024; // 5 MB ceiling within a session

/**
 * Centralized logging for the main process.
 *
 * Three levels. `event` (start-up, state changes, one line per dictation) and
 * `error` also go to the Debug console; `detail` does not. Every line is kept in
 * a bounded memory ring ("Save log"), detail in its own so per-decode lines cannot
 * push the errors out. The log FILE is off unless app-config.json
 * has `logging: true`. Callers never pass dictated text, only its length.
 */
const RING_LINES = 500;
const MAX_LINE_CHARS = 2000;
/** @type {{level: string, line: string, n: number}[]} events and errors */
let notable = [];
/** @type {{level: string, line: string, n: number}[]} */
let detail = [];
let lineNo = 0;
let fileOn = false;
let consoleSink = null;

/** onnxruntime prints its warnings on stderr, so they arrive as errors. */
const ENGINE_WARNING = /\[W:onnxruntime/;
/** The renderer's one line per dictation (app/renderer/app/diag.ts keeps the same list). */
const DICTATION_LINE = /^\[capture\] (✓|∅|⚠|✗|↻|live: \d)/;
const ERROR_LINE = /\b(error|failed|failure|uncaught|unhandled|refused|critical|could not|cannot|crashed|lost|not working|unavailable|timed out)\b/i;
const RENDERER_ERROR = /^(\[capture\] ERROR:|\[console:[^\]]*:error\])/;
const RENDERER_WARNING = /^(\[capture\] WARN:|\[console:[^\]]*:warning\])/;

function classify(message) {
  if (ENGINE_WARNING.test(message)) {
    return {
      level: 'detail',
      message: message.replace(/^\[capture\] ERROR:/, '[capture] WARN:').replace(/^(\[console:[^\]]*):error\]/, '$1:warning]'),
    };
  }
  if (DICTATION_LINE.test(message)) return { level: 'event', message };
  if (RENDERER_WARNING.test(message)) return { level: 'detail', message };
  if (RENDERER_ERROR.test(message) || ERROR_LINE.test(message)) return { level: 'error', message };
  return { level: 'detail', message };
}
// Pending lines, flushed on a microtask. The renderer forwards every
// console.error/warn through here, so a burst used to mean a burst of
// SYNCHRONOUS disk writes on the main process — blocking the tray, the popup
// and every IPC handler for the duration, on volume main doesn't control.
let queue = [];
let flushScheduled = false;
let writtenBytes = 0;
let writing = false;   // an fs.appendFile is currently in flight

function scheduleFlush() {
  if (flushScheduled) return;
  flushScheduled = true;
  setImmediate(flushQueue);
}

function flushQueue() {
  flushScheduled = false;
  // Only ONE append may be in flight. fs.appendFile does not serialize
  // overlapping calls, so a second flush landing while the first is still
  // writing interleaves the two buffers and corrupts lines mid-character.
  if (writing || queue.length === 0) return;
  const batch = queue.join('');
  queue = [];
  writing = true;

  // Bound the file: a long session (days of uptime) would otherwise grow it
  // without limit. At the cap, keep the most recent half rather than wiping to
  // empty — a days-long session must retain the lead-up to an intermittent
  // failure for diagnosis. Tracked in-process so the common path needs no stat.
  try {
    if (writtenBytes > MAX_LOG_BYTES) {
      try {
        const data = fs.readFileSync(logPath, 'utf8');
        const kept = data.slice(-Math.floor(MAX_LOG_BYTES / 2));
        fs.writeFileSync(logPath, kept);
        writtenBytes = Buffer.byteLength(kept);
      } catch (_e) {
        fs.writeFileSync(logPath, '');
        writtenBytes = 0;
      }
    }
    writtenBytes += Buffer.byteLength(batch);
    fs.appendFile(logPath, batch, () => {
      writing = false;
      // Anything queued while this write was in flight goes out next.
      if (queue.length > 0) scheduleFlush();
    });
  } catch (err) {
    writing = false;
  }
}

/**
 * @param {unknown[]} parts
 * @param {{level?: 'event', echo?: boolean}} [how]  echo false: the line came from
 *   the console it would be sent to.
 */
function write(parts, { level, echo = true } = {}) {
  // Variadic: callers pass `log('label:', value)` in several places and the
  // single-parameter version silently dropped everything after the first,
  // producing log lines that ended in a bare colon.
  const message = parts
    .map((p) => {
      if (typeof p === 'string') return p;
      // Errors FIRST. JSON.stringify(new Error('boom')) is '{}' because Error's
      // own properties are not enumerable, so every `log('label:', err)` call
      // site wrote a line ending in a useless empty object. That is what hid
      // "transcribe() called on main-process adapter" behind
      // "EngineManager: processAudio failed: {}" for a whole debugging session.
      if (p instanceof Error) {
        // Build the header from name+message rather than reusing V8's, whose
        // own first line can be stale for subclasses that assign `this.name`
        // after super() — AlreadyLoadingError would otherwise read "Error".
        const header = `${p.name}: ${p.message}`;
        const nl = typeof p.stack === 'string' ? p.stack.indexOf('\n') : -1;
        return nl === -1 ? header : `${header}${p.stack.slice(nl)}`;
      }
      try { return JSON.stringify(p); } catch { return String(p); }
    })
    .join(' ');
  const classed = level ? { level, message } : classify(message);
  const timestamp = new Date().toISOString();
  console.log(classed.message);
  const line = `[${timestamp}] ${classed.message.slice(0, MAX_LINE_CHARS)}`;
  const ring = classed.level === 'detail' ? detail : notable;
  ring.push({ level: classed.level, line, n: ++lineNo });
  if (ring.length > RING_LINES) ring.shift();
  if (echo && consoleSink && classed.level !== 'detail') {
    try { consoleSink(line); } catch (_e) { /* the window is going away */ }
  }
  if (!fileOn) return;
  queue.push(`${line}\n`);
  scheduleFlush();
}

/** A detail line, or an error when it reads as one. */
function log(...parts) { write(parts); }
/** Start-up and state changes. */
log.event = (...parts) => write(parts, { level: 'event' });
/** A line the capture window already printed: not sent back to it. */
log.fromRenderer = (...parts) => write(parts, { echo: false });

/** Flush synchronously — for shutdown, where a microtask may never run. */
function flushSync() {
  flushScheduled = false;
  if (queue.length === 0) return;
  const batch = queue.join('');
  queue = [];
  try { fs.appendFileSync(logPath, batch); } catch (_e) { /* ignore */ }
}

/**
 * Start a fresh log file (called on app startup). Nothing is written while file
 * logging is off.
 */
function clearLog() {
  queue = [];
  writtenBytes = 0;
  if (!fileOn) return;
  try { fs.writeFileSync(logPath, ''); } catch (_e) { /* ignore */ }
}

/** Switching the file on starts it with the lines kept in memory so far. */
function setFileLogging(on) {
  const next = !!on;
  if (next === fileOn) return;
  if (!next) flushSync();
  fileOn = next;
  if (!next) return;
  clearLog();
  queue = getLines().map((r) => `${r.line}\n`);
  scheduleFlush();
}

const isFileLogging = () => fileOn;
/** Where event and error lines go as they happen: the Debug console. */
function setConsoleSink(fn) { consoleSink = fn; }
/** The event and error lines kept so far, for a window that has just loaded. */
const consoleLines = () => notable.map((r) => r.line);
/** Both rings, oldest first. */
function getLines() {
  return [...notable, ...detail].sort((a, b) => a.n - b.n).map(({ level, line }) => ({ level, line }));
}

/** "Save log": write the memory ring into `dir`. Returns the file. */
function saveLog(dir, now = new Date()) {
  const stamp = now.toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  const file = path.join(dir, `mvp-echo-toolbar-log-${stamp}.txt`);
  fs.writeFileSync(file, `${getLines().map((r) => r.line).join('\n')}\n`);
  return file;
}

/**
 * Get the log file path.
 */
function getLogPath() {
  return logPath;
}

module.exports = {
  log, clearLog, getLogPath, flushSync,
  setFileLogging, isFileLogging, setConsoleSink, consoleLines, getLines, saveLog,
};
