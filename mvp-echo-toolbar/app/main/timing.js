/**
 * Phase 0 timing marks (FULL_SCAN_PLAN). Log only; nothing reads these back.
 */
const { log } = require('./logger');

/** Milliseconds since this process started. */
const sinceStart = () => Math.round(process.uptime() * 1000);

/** One `[timing] <name> ms=<n> key=val` line in the always-on log. */
function mark(name, ms, extra = {}) {
  const fields = Object.entries(extra).map(([k, v]) => ` ${k}=${v}`).join('');
  log(`[timing] ${name} ms=${Math.round(ms)}${fields}`);
}

module.exports = { mark, sinceStart };
