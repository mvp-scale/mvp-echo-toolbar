/**
 * Parallel range downloader for large model files.
 *
 * HuggingFace throttles per CONNECTION, not per client. Measured against their
 * CDN from one machine, anonymously:
 *
 *     1 connection    4.9 MB/s
 *     8 connections  50.7 MB/s
 *
 * Same link, no credentials — an API token changes nothing, because the limit is
 * per-stream. So a 1,182 MB encoder is ~4 minutes on one stream and ~25 seconds
 * on eight. This is HuggingFace's own sanctioned pattern; their `hf_transfer`
 * tool exists to do exactly this.
 *
 * `fetchImpl` is injected rather than imported for two reasons. It makes every
 * rule here testable without a network or a gigabyte of traffic — and in
 * production it must be Electron's `net.fetch`, which uses Chromium's network
 * stack. Node's own fetch ignores system proxy settings, PAC scripts and
 * corporate certificate stores, so using it would break every user behind a
 * corporate proxy who works fine today (parakeet currently fetches from the
 * renderer, where Chromium handles all of that).
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { DEADLINES, DeadlineError, withDeadline } = require('../stt/deadlines');
const { switchOn } = require('./switches');

/** How Chromium's stack (net.fetch) words its own timeouts. */
const NET_TIMEOUT = /\bnet::ERR_(?:\w+_)?TIMED_OUT\b/;

/**
 * A Chromium timeout is a timeout like ours, and must reach the caller as one:
 * otherwise model:ensure reads it as "no model store" and the renderer fetches
 * the same model again from the hub.
 */
function asTimeout(error) {
  if (error instanceof DeadlineError || !NET_TIMEOUT.test(error?.message)) return error;
  const timeout = new DeadlineError('download', 0);
  timeout.message = error.message;
  return timeout;
}

/**
 * Timeouts in a row, with no answer and no bytes, before they stop counting as
 * "retry the model store". A host that is blocked times out this way for ever,
 * and the caller only tries the hub for a failure that is not transient. Under
 * the three load attempts the app makes by itself.
 */
const MAX_CONNECT_TIMEOUTS = 2;
/** Destination path -> such timeouts in a row. Memory only. */
const connectTimeouts = new Map();

/**
 * What a failed download throws. `reached`: a GET was answered, so the host is
 * there and a timeout is worth retrying however often it happens.
 *
 * Giving up on a timeout changes only where the renderer fetches next. It says
 * nothing about this GPU.
 */
function downloadFailure(error, destPath, reached) {
  const failure = asTimeout(error);
  if (reached || !(failure instanceof DeadlineError)) {
    connectTimeouts.delete(destPath);
    return failure;
  }
  const count = (connectTimeouts.get(destPath) || 0) + 1;
  connectTimeouts.set(destPath, count);
  if (count < MAX_CONNECT_TIMEOUTS) return failure;
  return new Error(`model host unreachable: ${count} connection timeouts in a row with no data (${failure.message})`);
}

/** Bytes per chunk below which splitting costs more in round-trips than it saves. */
const MIN_CHUNK_BYTES = 1024 * 1024;

/**
 * Split `total` bytes into at most `connections` contiguous ranges.
 *
 * Every byte lands in exactly one range: gaps truncate the model, overlaps
 * corrupt it, and both fail silently at load time rather than at download time.
 */
function planRanges(total, connections, minChunkBytes = MIN_CHUNK_BYTES) {
  if (total <= 0) return [];
  // Never emit a zero-length range — `bytes=5-4` is malformed, not a no-op.
  const n = Math.max(1, Math.min(connections, Math.ceil(total / minChunkBytes), total));
  const size = Math.ceil(total / n);

  const ranges = [];
  for (let start = 0; start < total; start += size) {
    ranges.push({ start, end: Math.min(start + size - 1, total - 1) });
  }
  return ranges;
}

/**
 * A watchdog on SILENCE for one file's download, shared by all its requests.
 *
 * `wait()` bounds a single await (headers or the next chunk); `alive()` rearms
 * on every sign of life. There is deliberately no total limit: 1.2GB on a slow
 * link is slow, not broken. It is shared rather than per request because
 * Chromium queues ranges beyond its per-host connection limit, and a queued
 * request is silent while the download as a whole is healthy.
 *
 * `fail()` is also how one failed range stops its siblings.
 */
function createStallGuard(label, ms = DEADLINES.DOWNLOAD_STALL_MS) {
  const controller = new AbortController();
  const { signal } = controller;
  let timer = null;
  const fail = (error) => {
    clearTimeout(timer);
    if (signal.aborted) return;
    controller.abort(error);
  };
  // Not Promise.race against one long-lived promise: that keeps a reaction per
  // call, and through it every chunk, until the whole file is done.
  const wait = (promise) => new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    const settle = (fn, value) => {
      signal.removeEventListener('abort', onAbort);
      fn(value);
    };
    // The guard's reason wins: fetch's own abort listener was registered first,
    // so its AbortError can arrive before ours.
    Promise.resolve(promise).then(
      (value) => settle(resolve, value),
      (error) => settle(reject, signal.aborted ? signal.reason : error),
    );
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort);
  });
  const alive = () => {
    clearTimeout(timer);
    if (!controller.signal.aborted && switchOn('downloadStallAbort')) {
      timer = setTimeout(() => fail(new DeadlineError(`${label}: no data received, download`, ms)), ms);
    }
  };
  alive();
  return {
    /** Set once any GET for this file has been answered. */
    reached: false,
    signal,
    alive,
    fail,
    wait,
    done: () => clearTimeout(timer),
  };
}

/**
 * Aborted by abortAllDownloads(). Each download captures the current signal when
 * it starts, so one that starts afterwards is unaffected.
 */
let shutdownSignal = new AbortController();

/**
 * Stop every download in flight, for quit (MP-11).
 *
 * The .part files are removed synchronously because the process may be gone
 * before any catch block runs. Completed files are never touched, and an abort
 * says nothing about what this machine can run.
 */
function abortAllDownloads(reason = 'shutdown') {
  const dying = shutdownSignal;
  shutdownSignal = new AbortController();
  const error = new Error(`download aborted: ${reason}`);
  error.name = 'DownloadAbortedError';
  dying.abort(error);
}

/** Tie one .part and its guard to the shutdown signal. @returns {Function} untie */
function tieToShutdown(signal, partPath, guard) {
  const onAbort = () => {
    guard.fail(signal.reason);
    try { fs.rmSync(partPath, { force: true }); } catch (_e) { /* the catch path retries */ }
  };
  signal.addEventListener('abort', onAbort, { once: true });
  return () => signal.removeEventListener('abort', onAbort);
}

/**
 * Stream one response to disk at `offset`.
 *
 * Streams the body rather than buffering it, and writes ASYNCHRONOUSLY. Both
 * matter, and the first version of this got both wrong: it did `fs.writeSync`
 * of a whole `arrayBuffer()` per range, which blocked the event loop and
 * starved the very requests it was running concurrently. Measured against the
 * real CDN, that cost the entire benefit — 4.5 MB/s with eight ranges,
 * identical to a single stream, while the same eight ranges fetched without the
 * writes ran at 33 MB/s. It also held `connections × chunkSize` in memory:
 * 1.2 GB for this model.
 *
 * `expected` is how many bytes THIS request must deliver (null when unknown).
 * The finished file's size cannot show a short range in the middle: later
 * ranges write past it and leave a hole of zeros in a full-sized file.
 */
async function drainTo(handle, res, offset, bump, guard, expected) {
  let delivered = 0;
  const wrongCount = (got) =>
    new Error(`size mismatch at byte ${offset}: expected ${expected} bytes, got ${got}`);
  const write = async (chunk, position) => {
    guard.alive();
    const buf = Buffer.from(chunk);
    delivered += buf.length;
    // Before writing: the excess belongs to another request's part of the file.
    if (expected && delivered > expected) throw wrongCount(`at least ${delivered}`);
    await handle.write(buf, 0, buf.length, position);
    bump(buf.length);
    return buf.length;
  };
  const complete = () => {
    if (expected && delivered !== expected) throw wrongCount(delivered);
  };
  if (res.body && typeof res.body[Symbol.asyncIterator] === 'function') {
    const chunks = res.body[Symbol.asyncIterator]();
    let position = offset;
    try {
      for (;;) {
        const { value, done } = await guard.wait(chunks.next());
        if (done) break;
        guard.signal.throwIfAborted();
        position += await write(value, position);
      }
    } catch (error) {
      // Not awaited: on a hung stream return() would queue behind next().
      Promise.resolve(chunks.return?.()).catch(() => {});
      throw error;
    }
    complete();
    return;
  }
  // No streamable body (older impls, and the test double) — one write.
  const whole = await guard.wait(res.arrayBuffer());
  guard.signal.throwIfAborted();
  await write(whole, offset);
  complete();
}

/** Fetch under the guard and fail on a non-2xx status. */
async function guardedGet(url, init, fetchImpl, guard, describeFailure) {
  guard.signal.throwIfAborted();
  const res = await guard.wait(fetchImpl(url, { ...init, signal: guard.signal }));
  guard.reached = true;
  guard.alive();
  if (!res.ok) throw new Error(describeFailure(res.status));
  return res;
}

/**
 * Run every job; on the first failure abort the rest, and return only once all
 * have stopped, so nothing is still writing (or reporting progress) afterwards.
 */
async function runAll(jobs, guard) {
  let first = null;
  await Promise.allSettled(jobs.map(async (job) => {
    try {
      await job();
    } catch (error) {
      first = first || error;
      guard.fail(first);
      throw error;
    }
  }));
  if (first) throw first;
}

/** Ask for the size and whether ranges are honoured. Null size means "unknown". */
async function probe(url, fetchImpl, signal) {
  const controller = new AbortController();
  // A cancel must not wait out the HEAD deadline: a fetch that ignores its own
  // signal would otherwise hold the caller for DOWNLOAD_HEAD_MS.
  let onAbort = null;
  const cancelled = signal
    ? new Promise((_, reject) => {
      onAbort = () => { controller.abort(); reject(signal.reason); };
      if (signal.aborted) onAbort(); else signal.addEventListener('abort', onAbort, { once: true });
    })
    : null;
  try {
    const head = withDeadline(
      fetchImpl(url, { method: 'HEAD', signal: controller.signal }),
      DEADLINES.DOWNLOAD_HEAD_MS,
      'HEAD',
    );
    const res = await (cancelled ? Promise.race([head, cancelled]) : head);
    // A refusal's headers describe the error page, not the file.
    if (!res.ok) return { bytes: null, ranges: false };
    const get = (k) => (typeof res.headers?.get === 'function' ? res.headers.get(k) : undefined);
    const len = Number(get('content-length'));
    return {
      bytes: Number.isFinite(len) && len > 0 ? len : null,
      ranges: String(get('accept-ranges') || '').includes('bytes'),
    };
  } catch (error) {
    controller.abort();
    // A host that refuses HEAD is not a host that cannot serve the file.
    return { bytes: null, ranges: false, timedOut: asTimeout(error) instanceof DeadlineError };
  } finally {
    if (signal && onAbort) signal.removeEventListener('abort', onAbort);
  }
}

/**
 * The signal one download obeys: process shutdown, plus the caller's own signal
 * when it passed one (a per-install cancel). Either aborts it.
 */
function signalFor(callSignal) {
  return callSignal ? AbortSignal.any([shutdownSignal.signal, callSignal]) : shutdownSignal.signal;
}

/** Stream a file through sha256. Stops at the next chunk once `signal` aborts. */
async function sha256File(filePath, signal) {
  const hash = crypto.createHash('sha256');
  const stream = fs.createReadStream(filePath);
  try {
    for await (const chunk of stream) {
      signal?.throwIfAborted();
      hash.update(chunk);
    }
  } finally {
    stream.destroy();
  }
  return hash.digest('hex');
}

/**
 * Check a finished `.part` against its published sha256 BEFORE it is renamed,
 * so a corrupt or swapped file never sits at the real path. A null/absent hash
 * means the row has none to check; that is allowed, not an error.
 */
async function checkSha256(partPath, expected, signal, label) {
  if (!expected) return;
  let actual;
  try {
    actual = await sha256File(partPath, signal);
  } catch (error) {
    fs.rmSync(partPath, { force: true });
    throw error;
  }
  if (actual.toLowerCase() !== String(expected).toLowerCase()) {
    fs.rmSync(partPath, { force: true });
    const error = new Error(`sha256 mismatch for ${label}: expected ${expected}, got ${actual}`);
    error.code = 'SHA_MISMATCH';
    throw error;
  }
}

/**
 * Download `url` to `destPath`.
 *
 * Writes to `<dest>.part` and renames only after the size checks out, so an
 * interrupted or short download can never be mistaken for a complete one on the
 * next launch. That is the difference between self-healing and a permanent
 * failure loop: a corrupt file at the real path looks valid forever.
 *
 * @param {object}   opts
 * @param {number}   [opts.connections=8]
 * @param {number}   [opts.minChunkBytes] below this, splitting costs more round-trips than it saves
 * @param {number}   [opts.expectedBytes] known size; skips the download if the file already matches
 * @param {Function} opts.fetchImpl        `net.fetch` in production
 * @param {Function} [opts.onProgress]     ({loaded, total}) — must reach total
 * @param {string}   [opts.sha256]         hex digest; checked on the .part before the rename (null = none to check)
 * @param {AbortSignal} [opts.signal]      per-call cancel; aborting removes the .part and rejects with the signal's reason
 */
async function downloadFile(url, destPath, opts = {}) {
  const {
    connections = 8, expectedBytes, fetchImpl, onProgress, minChunkBytes = MIN_CHUNK_BYTES,
    sha256 = null, signal,
  } = opts;
  if (typeof fetchImpl !== 'function') throw new Error('downloadFile requires fetchImpl');
  const quit = signalFor(signal);
  quit.throwIfAborted();

  // Already here and the right size? Nothing to do. This is the entire point of
  // the exercise — a second launch must not touch the network.
  if (expectedBytes && fs.existsSync(destPath) && fs.statSync(destPath).size === expectedBytes) {
    onProgress?.({ loaded: expectedBytes, total: expectedBytes });
    return { path: destPath, bytes: expectedBytes, fromCache: true };
  }

  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  const partPath = `${destPath}.part`;
  // A leftover .part from a previous crash is not resumable yet; start clean
  // rather than append to bytes of unknown provenance.
  if (fs.existsSync(partPath)) fs.rmSync(partPath, { force: true });

  const info = await probe(url, fetchImpl, quit);
  quit.throwIfAborted();
  const total = expectedBytes || info.bytes;
  const useRanges = info.ranges && total && connections > 1;

  let loaded = 0;
  const bump = (n) => { loaded += n; onProgress?.({ loaded, total: total || loaded }); };

  const handle = await fs.promises.open(partPath, 'w');
  const guard = createStallGuard(path.basename(destPath));
  const untie = tieToShutdown(quit, partPath, guard);
  try {
    quit.throwIfAborted();
    if (!useRanges) {
      // One stream. Correct everywhere, just slower — and the only option when
      // the server will not do ranges.
      const res = await guardedGet(url, {}, fetchImpl, guard,
        (status) => `HTTP ${status} fetching ${url}`);
      await drainTo(handle, res, 0, bump, guard, total);
    } else {
      const ranges = planRanges(total, connections, minChunkBytes);
      await runAll(ranges.map(({ start, end }) => async () => {
        const res = await guardedGet(url, { headers: { Range: `bytes=${start}-${end}` } }, fetchImpl, guard,
          (status) => `HTTP ${status} on range ${start}-${end}`);
        // Positional writes: a chunk lands at its offset regardless of the order
        // it completes in, which is the whole reason these can run concurrently.
        await drainTo(handle, res, start, bump, guard, end - start + 1);
      }), guard);
    }
  } catch (err) {
    guard.fail(err);
    await handle.close();
    fs.rmSync(partPath, { force: true });
    throw downloadFailure(err, destPath, guard.reached);
  } finally {
    guard.done();
    untie();
  }
  await handle.close();

  const written = fs.statSync(partPath).size;
  if (total && written !== total) {
    fs.rmSync(partPath, { force: true });
    throw new Error(`size mismatch for ${url}: expected ${total} bytes, got ${written}`);
  }
  await checkSha256(partPath, sha256, quit, path.basename(destPath));

  // Atomic: the destination either does not exist or is complete. Never partial.
  fs.renameSync(partPath, destPath);
  connectTimeouts.delete(destPath);
  return { path: destPath, bytes: written, fromCache: false };
}

/**
 * Download a file that is published as several ordered parts.
 *
 * GitHub caps a release asset at 2 GB and the fp32 weights sidecar is 2,323 MB,
 * so it has to be split. That turns out to be the better shape anyway: separate
 * part URLs fetched concurrently give the same parallelism as Range requests
 * without requiring the server to honour Range, which removes both the
 * single-stream fallback and the class of bug where a server claims range
 * support and does not deliver it.
 *
 * Part sizes are NOT assumed uniform — each part's offset is the sum of the
 * lengths before it. Getting that wrong produces a file of exactly the right
 * size and entirely the wrong contents, detectable only when the model fails to
 * load after a multi-gigabyte download.
 *
 * @param {string[]} urls    parts, in order
 * @param {string}   destPath
 * @param {object}   opts    fetchImpl (required), onProgress, expectedBytes
 */
async function downloadParts(urls, destPath, opts = {}) {
  const {
    fetchImpl, onProgress, expectedBytes,
    connections = 8, minChunkBytes = MIN_CHUNK_BYTES, sha256 = null, signal,
  } = opts;
  if (typeof fetchImpl !== 'function') throw new Error('downloadParts requires fetchImpl');
  if (!Array.isArray(urls) || urls.length === 0) throw new Error('downloadParts requires at least one url');
  const quit = signalFor(signal);
  quit.throwIfAborted();

  if (expectedBytes && fs.existsSync(destPath) && fs.statSync(destPath).size === expectedBytes) {
    onProgress?.({ loaded: expectedBytes, total: expectedBytes });
    return { path: destPath, bytes: expectedBytes, fromCache: true };
  }

  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  const partPath = `${destPath}.part`;
  if (fs.existsSync(partPath)) fs.rmSync(partPath, { force: true });

  // Size every part first, so each one's absolute offset in the finished file is
  // known before anything is fetched. Part sizes are NOT assumed uniform:
  // assuming that yields a file of exactly the right size and entirely the wrong
  // contents, which only surfaces when the model fails to load.
  const probes = await Promise.all(urls.map((u) => probe(u, fetchImpl, quit)));
  quit.throwIfAborted();
  // Without the size of an earlier part, the later parts have no offset. Say so
  // now rather than after gigabytes have been fetched into the wrong places.
  const unsized = probes.slice(0, -1).filter((p) => !p.bytes);
  if (unsized.length) {
    const message = `could not determine the size of every part of ${path.basename(destPath)}`;
    // A timed-out HEAD must stay a timeout, so the caller retries this download.
    const error = unsized.some((p) => p.timedOut)
      ? new DeadlineError(`${message}: HEAD`, DEADLINES.DOWNLOAD_HEAD_MS)
      : new Error(message);
    throw downloadFailure(error, destPath, false);
  }
  const offsets = [];
  let base = 0;
  for (const p of probes) { offsets.push(base); base += p.bytes || 0; }

  let loaded = 0;
  const total = expectedBytes || (base || 0);
  const bump = (n) => { loaded += n; onProgress?.({ loaded, total: total || loaded }); };

  const handle = await fs.promises.open(partPath, 'w');
  const guard = createStallGuard(path.basename(destPath));
  const untie = tieToShutdown(quit, partPath, guard);
  try {
    quit.throwIfAborted();
    // Build ONE flat list of requests across every part, then run it all
    // concurrently. How many parts a file was split into is a packaging detail
    // — GitHub caps an asset at 2 GB — and must not decide how many connections
    // the download gets. Two parts fetched one-request-each measured 57 MB/s
    // against 116 MB/s for a single file with eight ranges.
    const jobs = [];
    urls.forEach((url, i) => {
      const { bytes, ranges } = probes[i];
      if (!ranges || !bytes) {
        jobs.push(async () => {
          const res = await guardedGet(url, {}, fetchImpl, guard,
            (status) => `HTTP ${status} fetching ${url}`);
          // The last part may be unsized: then it is whatever the file still needs.
          const whole = bytes || (expectedBytes ? expectedBytes - offsets[i] : null);
          await drainTo(handle, res, offsets[i], bump, guard, whole);
        });
        return;
      }
      for (const r of planRanges(bytes, connections, minChunkBytes)) {
        jobs.push(async () => {
          const res = await guardedGet(url, { headers: { Range: `bytes=${r.start}-${r.end}` } }, fetchImpl, guard,
            (status) => `HTTP ${status} on ${url} range ${r.start}-${r.end}`);
          await drainTo(handle, res, offsets[i] + r.start, bump, guard, r.end - r.start + 1);
        });
      }
    });

    await runAll(jobs, guard);
  } catch (err) {
    guard.fail(err);
    await handle.close();
    fs.rmSync(partPath, { force: true });
    throw downloadFailure(err, destPath, guard.reached);
  } finally {
    guard.done();
    untie();
  }
  await handle.close();

  const written = fs.statSync(partPath).size;
  if (expectedBytes && written !== expectedBytes) {
    fs.rmSync(partPath, { force: true });
    throw new Error(`size mismatch for ${destPath}: expected ${expectedBytes} bytes, got ${written}`);
  }
  await checkSha256(partPath, sha256, quit, path.basename(destPath));

  fs.renameSync(partPath, destPath);
  connectTimeouts.delete(destPath);
  return { path: destPath, bytes: written, fromCache: false };
}

module.exports = {
  planRanges, downloadFile, downloadParts, abortAllDownloads, sha256File, MIN_CHUNK_BYTES, MAX_CONNECT_TIMEOUTS,
};
