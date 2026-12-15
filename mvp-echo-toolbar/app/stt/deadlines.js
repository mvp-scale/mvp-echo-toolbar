/**
 * Every main-process deadline, in one place, with the helper that applies them.
 *
 * There is NO Windows baseline yet (FULL_SCAN_PLAN Phase 0), so each value is
 * deliberately generous: it exists to turn "forever" into "eventually", not to
 * police a slow machine. Tighten only from measured numbers.
 *
 * A deadline expiring means "unknown, retry later". It is never evidence about
 * what a GPU or a server can do: do not persist it, and never delete or prune a
 * model file because of it.
 *
 * Mutable on purpose so tests that use real sockets can shorten a bound.
 */
const DEADLINES = {
  // navigator.gpu.requestAdapter() in the hidden window. Normally well under a
  // second; a sleeping hybrid-GPU laptop or a driver reset can take several.
  // This also holds the startup ready gate, so it is the longest a wedged GPU
  // process can keep the tray on "Starting up...". Expiry = indeterminate, which
  // trusts the saved engine choice and is not cached.
  GPU_PROBE_MS: 30_000,

  // HEAD request that sizes a model file. A few hundred bytes. Expiry falls back
  // to a plain single-stream GET, as a refused HEAD already did.
  DOWNLOAD_HEAD_MS: 30_000,

  // SILENCE during a model download: no response headers and no body chunk on
  // ANY request for the file. Rearmed by every chunk, so total time is
  // unlimited. Shared across the parallel ranges because Chromium queues some of
  // them (6 HTTP/1.1 connections per host), and a queued range is not a stall.
  // Long because there is no resume: a false abort restarts the file from zero.
  DOWNLOAD_STALL_MS: 120_000,

  // Binding a loopback socket. Effectively instant; present only so that
  // model:ensure cannot pend forever.
  MODEL_SERVER_START_MS: 30_000,

  // A lazily created popup reaching ready-to-show (countdown:update). Normally
  // about a second; allows for a cold, antivirus-scanned, busy machine.
  POPUP_READY_MS: 15_000,

  // The capture window confirming it received a hotkey press. Milliseconds
  // when healthy; the rest is room for a stalled machine. Expiry only warns.
  HOTKEY_RECEIPT_MS: 5_000,

  // Small remote queries: /health and /v1/models, headers AND body. Was 10s for
  // headers only; transcription and model switch keep their own longer limits.
  REMOTE_QUERY_MS: 15_000,
};

class DeadlineError extends Error {
  constructor(label, ms) {
    // "timed out" is load-bearing: callers classify it as transport, not capability.
    super(`${label} timed out after ${ms}ms`);
    this.name = 'DeadlineError';
  }
}

/**
 * Settle with `promise`, or reject with DeadlineError after `ms`.
 *
 * This stops WAITING; it does not cancel the work. Pair it with an
 * AbortController where the underlying operation can be cancelled.
 */
function withDeadline(promise, ms, label) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new DeadlineError(label, ms)), ms); }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * What model:ensure answers when it fails. `transient` marks a timeout: the
 * renderer must retry the model store, not download the same model from the hub.
 */
function ensureFailure(error) {
  const failure = { success: false, error: error.message };
  if (error instanceof DeadlineError) failure.transient = true;
  return failure;
}

module.exports = { DEADLINES, DeadlineError, withDeadline, ensureFailure };
