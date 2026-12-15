/**
 * Every child process the app spawns, so quit can end them.
 *
 * Without this a quit during a transcription left sherpa-onnx / ffmpeg running
 * for up to its own spawn timeout (MP-11). Only processes registered here are
 * ever killed.
 */
const live = new Set();

/** Register a spawned child. It drops out by itself when it ends. */
function trackChild(child) {
  if (!child || typeof child.once !== 'function') return child;
  live.add(child);
  const forget = () => live.delete(child);
  child.once('close', forget);
  child.once('exit', forget);
  // 'error' without a pid means the spawn never happened. With a pid it can be a
  // failed kill, and the process may still be running.
  child.once('error', () => { if (!child.pid) forget(); });
  return child;
}

/** @returns {number} how many were signalled. */
function killAllChildren() {
  let n = 0;
  for (const child of live) {
    try { if (child.kill()) n++; } catch (_e) { /* already gone */ }
  }
  live.clear();
  return n;
}

function liveChildCount() {
  return live.size;
}

module.exports = { trackChild, killAllChildren, liveChildCount };
