/**
 * The model installer: the one place that moves a model from "a registry row" to
 * "files on disk plus an install record" (plan section 4).
 *
 * Rules it enforces, in the order they bite:
 *
 *  - ONE active install. Further requests are "queued" and can be cancelled.
 *    Single-flight is per `modelId/variant`: asking twice for the same one shares
 *    one download and one result.
 *  - Preflight before a byte moves: free space must cover the MISSING bytes plus
 *    10% plus 200 MB, and a refusal names both numbers.
 *  - Per file: skip it when its size already matches, else the existing
 *    downloader (.part, ranges, stall guard, size check, sha256) then rename.
 *  - Bounded retry, here and not at the callers: one automatic retry per file on a
 *    transport error, then `failed`. Never on a sha mismatch or a full disk.
 *  - Failure never deletes a finished file and never touches an existing record.
 *    Only a `.part` is removed, and only the downloader's own abort/failure path
 *    does that (this module sweeps again on cancel as a belt).
 *  - The record is written once, after every file, and only then.
 *  - `force` (the Re-download action) fetches every file again, each to its own
 *    temporary name (checked, then renamed over the old one). The working file is
 *    never deleted first, so a failed or cancelled re-download leaves the model
 *    exactly as it was.
 *  - Remove is refused for the selected and the bundled model, and deletes only
 *    files no other record lists.
 *
 * A variant published as one archive (the registry's `archive` descriptor) is
 * fetched as that archive, sha256-checked, and only its listed files are extracted
 * (model-archive.js: temp folder, every file proven, then renamed into place); the
 * rest of the rules are the same.
 *
 * Everything with side effects is injected (see createInstaller), so the fault
 * cases (cancel, disk full, sha mismatch, offline, kill, remove-active) are
 * tests of this logic, not of the network.
 */

const fs = require('fs');
const path = require('path');
const { downloadFile, downloadParts, sha256File } = require('./model-downloader');
const {
  manifestFromRow, archiveFromRow, storePath, sourceFor, sourceUrls, sizeOk, sizeOnDisk, recordedNames, throttleProgress,
} = require('./model-store');
const { insideRoot } = require('./model-installs');
const { installFromArchive, extractWithTar } = require('./model-archive');

const MB = 1024 * 1024;
/** Headroom on top of the missing bytes: 10% plus a flat 200 MB. */
const PREFLIGHT_PERCENT = 0.1;
const PREFLIGHT_FLAT_BYTES = 200 * MB;
/** Pause before a file's one automatic retry. */
const RETRY_DELAY_MS = 1500;

/** Temporary name a re-downloaded file gets before it is renamed over the working one. */
const REDOWNLOAD_SUFFIX = '.redl';

/** Error codes the installer reports (also `code` on every failed result). */
const CODES = Object.freeze({
  NOT_INSTALLABLE: 'NOT_INSTALLABLE',
  NOT_MIRRORED: 'NOT_MIRRORED',
  UNKNOWN_MODEL: 'UNKNOWN_MODEL',
  UNKNOWN_VARIANT: 'UNKNOWN_VARIANT',
  DISK_SPACE: 'DISK_SPACE',
  DISK_FULL: 'DISK_FULL',
  SHA_MISMATCH: 'SHA_MISMATCH',
  EXTRACT_FAILED: 'EXTRACT_FAILED',
  TRANSPORT: 'TRANSPORT',
  CANCELLED: 'CANCELLED',
  BUSY: 'BUSY',
  SELECTED: 'SELECTED',
  BUNDLED: 'BUNDLED',
  NOT_INSTALLED: 'NOT_INSTALLED',
});

const keyOf = (modelId, variant) => `${modelId}/${variant}`;

function formatBytes(n) {
  if (n >= 1024 * MB) return `${(n / (1024 * MB)).toFixed(2)} GB`;
  return `${(n / MB).toFixed(1)} MB`;
}

function cancelError(reason = 'cancelled') {
  const error = new Error(`download aborted: ${reason}`);
  error.name = 'DownloadAbortedError';
  return error;
}

const isAbort = (error, signal) => Boolean(signal?.aborted) || error?.name === 'DownloadAbortedError';

/** A failure worth one more try: the network, not the disk and not the content. */
function isRetryable(error) {
  if (error?.code === 'SHA_MISMATCH') return false;
  if (error?.code === 'ENOSPC' || error?.code === 'EROFS') return false;
  return true;
}

/**
 * Registry-row facts the installer needs, isolated so a row-shape change is one
 * edit. `status` gates installability (plan section 3); `bundled` models ship in
 * the app and are neither installed nor removed here.
 */
function rowFacts(row) {
  return {
    bundled: row.bundled === true,
    installable: (row.status === 'ready' || row.status === 'experimental')
      && row.engine !== 'remote' && row.bundled !== true,
    status: row.status,
    statusReason: row.statusReason || null,
  };
}

const defaultSleep = (ms, signal) => new Promise((resolve, reject) => {
  if (signal?.aborted) { reject(signal.reason); return; }
  const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
  const onAbort = () => { clearTimeout(timer); reject(signal.reason); };
  signal?.addEventListener('abort', onAbort, { once: true });
});

/**
 * @param {object}   deps
 * @param {string}   deps.root           the models directory
 * @param {{get(id): object|null}} deps.registry
 * @param {object}   deps.installs       record store (WP1 model-installs.js); sync or async:
 *                                       `get(key)`, `set(key, record)`, `remove(key)`, `all()`
 *                                       where key is `modelId/variant` and `all()` is `{key: record}`
 * @param {Function} deps.fetchImpl      `net.fetch` in production
 * @param {Function} [deps.isSelected]   `(modelId, variant) => boolean`; selected models cannot be removed
 * @param {Function} [deps.onProgress]   `{modelId, variant, file, loaded, total, pct}` (throttled)
 * @param {Function} [deps.onChanged]    `{modelId, variant, state}` on every state change
 * @param {Function} [deps.statfs]       `fs.statfsSync`-shaped
 * @param {Function} [deps.download] [deps.downloadMulti] [deps.sha256File] [deps.sleep] [deps.now]
 */
function createInstaller(deps) {
  const {
    root, registry, installs, fetchImpl,
    isSelected = () => false,
    onProgress, onChanged,
    statfs = (p) => fs.statfsSync(p),
    download = downloadFile,
    downloadMulti = downloadParts,
    hashFile = sha256File,
    extract = extractWithTar,
    sleep = defaultSleep,
    now = () => new Date(),
    nowMs = Date.now,
    base: baseOverride,
    connections = 8,
    retryDelayMs = RETRY_DELAY_MS,
    log = () => {},
  } = deps;
  if (!root) throw new Error('createInstaller: root is required');
  if (!registry || !installs) throw new Error('createInstaller: registry and installs are required');

  /** The running install, or null. */
  let active = null;
  /** Waiting installs, FIFO. */
  const queue = [];
  /** key -> last settled result, so the catalog can show Failed / Partly downloaded. */
  const settled = new Map();

  const changed = (modelId, variant, state, extra = {}) => {
    try { onChanged?.({ modelId, variant, state, ...extra }); } catch { /* a listener must not break an install */ }
  };

  /** Resolve a request to everything an install needs, or a structured refusal. */
  function prepare(modelId, variant, force = false) {
    const row = registry.get(modelId);
    if (!row) return { error: { code: CODES.UNKNOWN_MODEL, error: `unknown model: ${modelId}` } };
    const facts = rowFacts(row);
    if (facts.bundled) {
      return { error: { code: CODES.BUNDLED, error: `${modelId} is bundled with the app; there is nothing to install` } };
    }
    if (!facts.installable) {
      const why = facts.statusReason ? `: ${facts.statusReason}` : '';
      return { error: { code: CODES.NOT_INSTALLABLE, error: `${modelId} cannot be installed (${facts.status})${why}` } };
    }
    let manifest;
    try { manifest = manifestFromRow(row); } catch (e) {
      return { error: { code: CODES.NOT_INSTALLABLE, error: e.message } };
    }
    const files = manifest[variant];
    if (!files) return { error: { code: CODES.UNKNOWN_VARIANT, error: `${modelId} has no variant ${variant}` } };
    // A row with no download source cannot be fetched (never the v2 release). Only
    // refused when something is actually missing: a complete one has nothing to fetch.
    if (force && isSelected(modelId, variant)) {
      return { error: { code: CODES.SELECTED, error: 'This model is selected and may be in use. Switch to another model first, then re-download it.' } };
    }
    const archive = archiveFromRow(row, variant);
    if (!baseOverride && !archive && files.some((f) => force || !sizeMatches(f))) {
      const source = sourceFor(row);
      if (source.kind === 'none') {
        return { error: { code: CODES.NOT_MIRRORED, error: `${modelId} cannot be downloaded: ${source.reason}` } };
      }
    }
    return { row, manifest, files, archive };
  }

  /** Present at its recorded size; with no size recorded, present and not empty. */
  const sizeMatches = (f) => {
    const size = sizeOnDisk(root, f.name);
    return size !== null && sizeOk(size, f.bytes);
  };

  const sweepParts = (files) => {
    for (const f of files) {
      try { fs.rmSync(`${storePath(root, f.name)}.part`, { force: true }); } catch { /* best effort */ }
      // Only a re-download's own temporary file: never the model's working file.
      try { fs.rmSync(`${storePath(root, f.name)}${REDOWNLOAD_SUFFIX}`, { force: true }); } catch { /* best effort */ }
      try { fs.rmSync(`${storePath(root, f.name)}${REDOWNLOAD_SUFFIX}.part`, { force: true }); } catch { /* best effort */ }
    }
  };

  /** Preflight. Returns null when there is room (or room cannot be measured). */
  function preflight(files, force = false, archive = null) {
    let missing = files.filter((f) => force || !sizeMatches(f)).reduce((n, f) => n + (f.bytes || 0), 0);
    if (missing === 0) return null;
    // An archive is downloaded next to the files it is unpacked into.
    if (archive) missing += archive.bytes || 0;
    const needed = missing + Math.ceil(missing * PREFLIGHT_PERCENT) + PREFLIGHT_FLAT_BYTES;
    let free;
    try {
      fs.mkdirSync(root, { recursive: true });
      const s = statfs(root);
      free = Number(s.bavail) * Number(s.bsize);
      if (!Number.isFinite(free)) return null;
    } catch (e) {
      // Free space we cannot measure is not a reason to refuse; ENOSPC will
      // still surface from the write itself.
      log(`ModelInstaller: could not measure free space (${e.message})`);
      return null;
    }
    if (free >= needed) return null;
    return {
      code: CODES.DISK_SPACE,
      error: `Not enough disk space: need ${formatBytes(needed)} (${needed} bytes: ${formatBytes(missing)} to download + 10% + 200 MB), `
        + `only ${formatBytes(free)} (${free} bytes) free`,
      neededBytes: needed,
      freeBytes: free,
    };
  }

  /** One file, with its single automatic retry. */
  async function fetchFile(ctx, f, report) {
    const { row, signal, force } = ctx;
    const source = baseOverride ? { kind: 'mirror', base: baseOverride } : sourceFor(row);
    const final = storePath(root, f.name);
    // A re-download lands beside the working file and replaces it by rename; the
    // downloader would otherwise treat the right-sized working file as "already here".
    const dest = force ? `${final}${REDOWNLOAD_SUFFIX}` : final;
    if (force) fs.rmSync(dest, { force: true }); // our own leftover temp, never the model
    const common = {
      fetchImpl, onProgress: report, expectedBytes: f.bytes, connections, sha256: f.sha256 || null, signal,
    };
    for (let attempt = 0; ; attempt++) {
      try {
        const where = sourceUrls(row, f, source);
        if (where.parts) await downloadMulti(where.parts, dest, common);
        else await download(where.url, dest, common);
        if (force) fs.renameSync(dest, final);
        return;
      } catch (error) {
        if (isAbort(error, signal)) throw error;
        if (attempt >= 1 || !isRetryable(error)) throw error;
        log(`ModelInstaller: ${f.name} failed (${error.message}); retrying once`);
        await sleep(retryDelayMs, signal);
      }
    }
  }

  /** One automatic retry of `fn` on a transport error (never a bad hash, a full disk or a bad archive). */
  async function withRetry(signal, label, fn) {
    for (let attempt = 0; ; attempt++) {
      try { return await fn(); } catch (error) {
        if (isAbort(error, signal) || attempt >= 1 || !isRetryable(error) || error?.code === 'EXTRACT_FAILED') throw error;
        log(`ModelInstaller: ${label} failed (${error.message}); retrying once`);
        await sleep(retryDelayMs, signal);
      }
    }
  }

  async function run(item) {
    const { modelId, variant, key, controller, row, files, force, archive } = item;
    const signal = controller.signal;
    const total = files.reduce((n, f) => n + (f.bytes || 0), 0);
    const emit = throttleProgress((p) => {
      try { onProgress?.({ modelId, variant, ...p }); } catch { /* listener errors stay out */ }
    }, nowMs);
    const fail = (code, error, extra = {}) => {
      const completed = files.filter(sizeMatches).length;
      const result = {
        success: false, modelId, variant, code, error,
        // A failed re-download leaves a complete model, not a partial one.
        state: !force && completed > 0 && code !== CODES.DISK_SPACE ? 'partial' : 'failed',
        completed, total: files.length, ...extra,
      };
      return result;
    };

    const refusal = preflight(files, force, archive);
    if (refusal) return fail(refusal.code, refusal.error, { neededBytes: refusal.neededBytes, freeBytes: refusal.freeBytes });

    fs.mkdirSync(root, { recursive: true });
    let done = 0;
    let downloadedAll = true;
    const needArchive = Boolean(archive) && (force || !files.every(sizeMatches));
    // Everything already here: nothing was checked now. A file with no recorded hash was not proven either.
    if (archive && (!needArchive || !files.every((f) => f.sha256))) downloadedAll = false;
    if (needArchive) {
      const report = ({ loaded }) => emit({
        file: path.posix.basename(new URL(archive.url).pathname), loaded: Math.floor(loaded * 0.95), total: archive.bytes,
        pct: archive.bytes ? Math.min(95, Math.round((loaded / archive.bytes) * 95)) : 0,
      });
      try {
        await withRetry(signal, `${modelId} archive`, () => installFromArchive({
          root, row, files, archive, download, extract, hashFile, fetchImpl, onProgress: report, connections, signal, log,
        }));
      } catch (error) {
        if (isAbort(error, signal)) return fail(CODES.CANCELLED, 'cancelled', { cancelled: true, state: 'cancelled' });
        const code = error?.code === 'SHA_MISMATCH' ? CODES.SHA_MISMATCH
          : error?.code === 'EXTRACT_FAILED' ? CODES.EXTRACT_FAILED
            : (error?.code === 'ENOSPC' ? CODES.DISK_FULL : CODES.TRANSPORT);
        return fail(code, error?.message || String(error));
      }
      emit({ file: 'unpacked', loaded: archive.bytes, total: archive.bytes, pct: 100 });
      done = total;
    }
    for (const f of needArchive ? [] : files) {
      if (signal.aborted) return fail(CODES.CANCELLED, 'cancelled', { cancelled: true, state: 'cancelled' });
      if (!force && sizeMatches(f)) {
        done += f.bytes || 0;
        downloadedAll = false; // present before this run: its hash was not checked now
        continue;
      }
      const report = ({ loaded }) => emit({
        file: f.name, loaded: done + loaded, total, pct: total ? Math.min(100, Math.round(((done + loaded) / total) * 100)) : 0,
      });
      if (!f.sha256) downloadedAll = false;
      try {
        await fetchFile({ row, signal, force }, f, report);
      } catch (error) {
        if (isAbort(error, signal)) {
          sweepParts(files);
          return fail(CODES.CANCELLED, 'cancelled', { cancelled: true, state: 'cancelled' });
        }
        sweepParts([f]);
        const code = error?.code === 'SHA_MISMATCH' ? CODES.SHA_MISMATCH
          : (error?.code === 'ENOSPC' ? CODES.DISK_FULL : CODES.TRANSPORT);
        return fail(code, error?.message || String(error), { file: f.name });
      }
      done += f.bytes || sizeOnDisk(root, f.name) || 0;
    }

    const previous = await installs.get(key);
    const stamp = now().toISOString();
    const source = !archive && baseOverride ? { kind: 'mirror', base: baseOverride } : sourceFor(row);
    await installs.set(key, {
      version: row.version ?? null,
      // A file whose size the registry does not know is recorded at the size now on
      // disk, so every later check can be exact.
      files: files.map((f) => ({ store: f.name, bytes: f.bytes ?? sizeOnDisk(root, f.name), sha256: f.sha256 || null })),
      installedAt: stamp,
      source: `${source.kind}:${source.base}`,
      verifiedAt: downloadedAll ? stamp : (previous?.verifiedAt ?? null),
      adopted: false,
      lastUsedAt: previous?.lastUsedAt ?? null,
    });
    return { success: true, modelId, variant, state: 'installed', bytes: total };
  }

  function pump() {
    if (active || queue.length === 0) return;
    const item = queue.shift();
    active = item;
    changed(item.modelId, item.variant, 'installing');
    Promise.resolve()
      .then(() => run(item))
      .catch((error) => ({
        success: false, modelId: item.modelId, variant: item.variant, code: CODES.TRANSPORT,
        state: 'failed', error: error?.message || String(error),
      }))
      .then((result) => {
        settled.set(item.key, result);
        active = null;
        changed(item.modelId, item.variant, result.state, result.success ? {} : { code: result.code });
        item.resolve(result);
        pump();
      });
  }

  /**
   * Install (or repair: only the files that fail their size check are fetched).
   * With `{force: true}` every file is fetched again (Re-download), never deleting
   * the working file first.
   * Resolves with `{success, state, ...}` when it finishes; never rejects.
   */
  function install(modelId, variant, opts = {}) {
    const force = Boolean(opts && opts.force);
    const key = keyOf(modelId, variant);
    if (active?.key === key) return active.promise;
    const waiting = queue.find((q) => q.key === key);
    if (waiting) return waiting.promise;

    const prepared = prepare(modelId, variant, force);
    if (prepared.error) {
      return Promise.resolve({ success: false, modelId, variant, state: 'failed', ...prepared.error });
    }
    const item = {
      key, modelId, variant, force, ...prepared, controller: new AbortController(), resolve: null, promise: null,
    };
    item.promise = new Promise((resolve) => { item.resolve = resolve; });
    settled.delete(key);
    const wasBusy = Boolean(active);
    queue.push(item);
    if (wasBusy) changed(modelId, variant, 'queued');
    pump();
    return item.promise;
  }

  /** Cancel an active or queued install. Finished files stay; only the .part goes. */
  function cancel(modelId, variant) {
    const key = keyOf(modelId, variant);
    if (active?.key === key) {
      active.controller.abort(cancelError('cancelled'));
      return { success: true, state: 'cancelling' };
    }
    const i = queue.findIndex((q) => q.key === key);
    if (i >= 0) {
      const [item] = queue.splice(i, 1);
      const result = { success: false, modelId, variant, code: CODES.CANCELLED, cancelled: true, state: 'cancelled', error: 'cancelled' };
      settled.set(key, result);
      changed(modelId, variant, 'cancelled');
      item.resolve(result);
      return { success: true, state: 'cancelled' };
    }
    return { success: false, error: 'not installing' };
  }

  const isBusy = (key) => active?.key === key || queue.some((q) => q.key === key);

  /**
   * Remove one installed variant. Refused for the selected model, the bundled
   * model and anything installing. Deletes only files no OTHER record lists.
   */
  async function remove(modelId, variant) {
    const key = keyOf(modelId, variant);
    const row = registry.get(modelId);
    if (!row) return { success: false, code: CODES.UNKNOWN_MODEL, error: `unknown model: ${modelId}` };
    if (rowFacts(row).bundled) {
      return { success: false, code: CODES.BUNDLED, error: `${modelId} is bundled with the app and cannot be removed` };
    }
    if (isSelected(modelId, variant)) {
      return { success: false, code: CODES.SELECTED, error: 'This model is selected. Switch to another model first, then remove it.' };
    }
    if (isBusy(key)) {
      return { success: false, code: CODES.BUSY, error: 'This model is installing. Cancel the install first.' };
    }
    let manifest;
    try { manifest = manifestFromRow(row); } catch (e) {
      return { success: false, code: CODES.NOT_INSTALLABLE, error: e.message };
    }
    const record = await installs.get(key);
    // A partial install has no record; its finished files are the row's.
    const mine = new Map();
    for (const f of manifest[variant] || []) mine.set(f.name, f.bytes);
    for (const f of record?.files || []) mine.set(f.store, f.bytes);
    if (mine.size === 0) return { success: false, code: CODES.UNKNOWN_VARIANT, error: `${modelId} has no variant ${variant}` };

    const protect = recordedNames(await installs.all(), [key]);
    const removed = [];
    let freedBytes = 0;
    for (const [name, bytes] of mine) {
      if (protect.has(name)) continue;
      const full = insideRoot(root, name);
      if (!full) { log(`ModelInstaller: not deleting ${String(name).slice(0, 80)}: it is outside the models folder`); continue; }
      const p = full;
      try {
        if (fs.existsSync(p)) {
          const size = fs.statSync(p).size;
          fs.rmSync(p, { force: true });
          removed.push(name);
          freedBytes += size || bytes;
        }
        fs.rmSync(`${p}.part`, { force: true });
      } catch (e) {
        log(`ModelInstaller: could not delete ${name}: ${e.message}`);
      }
    }
    // A CPU model's folder goes with its last file.
    if (row.engine === 'local' && row.storeKey) {
      try { fs.rmdirSync(path.join(root, 'cpu', row.storeKey)); } catch { /* not empty or gone */ }
    }
    await installs.remove(key);
    settled.delete(key);
    changed(modelId, variant, 'removed');
    return { success: true, modelId, variant, removed, freedBytes };
  }

  /**
   * Check the files against the record: exists, size, and sha256 where one is
   * known. Deletes nothing; a mismatch is for the UI to offer Repair on.
   */
  async function verify(modelId, variant) {
    const key = keyOf(modelId, variant);
    const record = await installs.get(key);
    if (!record) return { success: false, code: CODES.NOT_INSTALLED, error: `${key} has no install record` };
    if (isBusy(key)) return { success: false, code: CODES.BUSY, error: 'This model is installing.' };
    const files = [];
    for (const f of record.files || []) {
      const p = insideRoot(root, f.store);
      let status;
      let note;
      if (!p) {
        log(`ModelInstaller: not checking ${String(f.store).slice(0, 80)}: it is outside the models folder`);
        status = 'missing';
      } else {
        try {
          const size = fs.statSync(p).size;
          const sized = typeof f.bytes === 'number';
          if (sized ? size !== f.bytes : size === 0) status = 'size';
          else if (!f.sha256) {
            status = sized ? 'unchecked' : 'unrecorded';
            if (!sized) note = 'size/sha not recorded';
          } else status = (await hashFile(p)).toLowerCase() === String(f.sha256).toLowerCase() ? 'ok' : 'mismatch';
        } catch {
          status = 'missing';
        }
      }
      files.push({ store: f.store, status, ...(note ? { note } : {}) });
    }
    const damaged = files.filter((f) => f.status === 'size' || f.status === 'mismatch' || f.status === 'missing');
    const ok = damaged.length === 0;
    if (ok && files.every((f) => f.status === 'ok')) {
      await installs.set(key, { ...record, verifiedAt: now().toISOString() });
    }
    return { success: true, modelId, variant, ok, files, damaged: damaged.map((f) => f.store) };
  }

  /**
   * After `loadedVariant` loaded this session: drop THIS model's other variants
   * (never fp16, never a file another record lists) and their records. Never
   * while anything is installing.
   */
  async function pruneAfterLoad(modelId, loadedVariant) {
    const row = registry.get(modelId);
    if (!row || active || queue.length) return { success: true, removed: [] };
    let manifest;
    try { manifest = manifestFromRow(row); } catch { return { success: true, removed: [] }; }
    if (!Object.hasOwn(manifest, loadedVariant)) return { success: true, removed: [] };
    const keep = manifest[loadedVariant];
    if (!keep.every(sizeMatches)) return { success: true, removed: [] };

    const records = await installs.all();
    // Variants other than the loaded one, plus fp16 (a GPU probe may flip back).
    const spare = new Set([...keep, ...(manifest.fp16 || [])].map((f) => f.name));
    const protect = recordedNames(records, Object.keys(records).filter((k) => k.startsWith(`${modelId}/`) && k !== keyOf(modelId, loadedVariant)));
    const removed = [];
    for (const [v, files] of Object.entries(manifest)) {
      if (v === loadedVariant || v === 'fp16') continue;
      for (const f of files) {
        if (spare.has(f.name) || protect.has(f.name)) continue;
        const p = storePath(root, f.name);
        try { if (fs.existsSync(p)) { fs.rmSync(p, { force: true }); removed.push(f.name); } } catch { /* never fail a load over it */ }
      }
      const k = keyOf(modelId, v);
      if (records[k] && !files.every(sizeMatches)) await installs.remove(k);
    }
    return { success: true, removed };
  }

  /** What the catalog shows for one model/variant right now. */
  function stateOf(modelId, variant) {
    const key = keyOf(modelId, variant);
    if (active?.key === key) return { state: 'installing' };
    if (queue.some((q) => q.key === key)) return { state: 'queued', position: queue.findIndex((q) => q.key === key) + 1 };
    const last = settled.get(key);
    if (last && !last.success) return { state: last.state, code: last.code, error: last.error };
    return { state: 'idle' };
  }

  return {
    install, cancel, remove, verify, pruneAfterLoad, stateOf,
    snapshot: () => ({
      active: active ? { modelId: active.modelId, variant: active.variant } : null,
      queued: queue.map((q) => ({ modelId: q.modelId, variant: q.variant })),
    }),
  };
}

/**
 * Bind WP1's model-installs.js (functions of `modelsRoot`, structured results) to
 * the `{get, set, remove, all}` shape the installer takes. A failed write throws,
 * so the install reports it instead of claiming a model that has no record.
 */
function installsFor(modelsRoot, mod = require('./model-installs')) {
  const split = (key) => { const i = key.indexOf('/'); return [key.slice(0, i), key.slice(i + 1)]; };
  const must = (r) => { if (!r.success) throw new Error(r.error || 'installed.json write failed'); return r; };
  return {
    get: (key) => mod.getRecord(modelsRoot, ...split(key)).record,
    set: (key, record) => { must(mod.writeRecord(modelsRoot, ...split(key), record)); },
    remove: (key) => { must(mod.removeRecord(modelsRoot, ...split(key))); },
    all: () => mod.readInstalls(modelsRoot).records,
  };
}

module.exports = {
  createInstaller, installsFor, CODES, REDOWNLOAD_SUFFIX, PREFLIGHT_PERCENT, PREFLIGHT_FLAT_BYTES, RETRY_DELAY_MS, formatBytes,
};
