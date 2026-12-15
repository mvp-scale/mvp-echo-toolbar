/**
 * Where the GPU model lives on disk, and how it gets there.
 *
 * Replaces parakeet.js's IndexedDB cache for the file layer. That cache was
 * observed losing a healthy 2.3GB copy between two inits thirty seconds apart,
 * with `persistent=true` reported both times — after which the app re-downloaded
 * the whole model. Files on disk with known sizes do not do that, and can be
 * checked without a browser.
 *
 * Two decisions are load-bearing.
 *
 * LOCAL, NOT ROAMING. `app.getPath('userData')` is %APPDATA%\Roaming on Windows.
 * On a domain-joined machine with roaming profiles, a gigabyte there is synced
 * to a server at every logon. Config stays in Roaming; model blobs go to Local.
 *
 * OUR OWN CDN, NOT HUGGINGFACE. Measured single-stream: 29.9 MB/s from GitHub
 * release assets against 4.9 MB/s from huggingface.co. Six times faster on ONE
 * connection, which is what makes this viable even if Chromium collapses
 * concurrent requests onto a single HTTP/2 socket. The model is cc-by-4.0, so
 * redistribution is permitted with attribution.
 */

const fs = require('fs');
const path = require('path');
const { downloadFile, downloadParts } = require('./model-downloader');

/** Where a published release lives, for rows that name a tag instead of a base URL. */
const RELEASE_ROOT = 'https://github.com/mvp-scale/mvp-echo-toolbar/releases/download';

/**
 * The v2 GPU model is the registry's one legacy-named WebGPU row (flat store
 * names, adopted in place). Found by that property, not by id, so no model name
 * is written down here: the registry is the only place that has one.
 */
const V2_ROW = require('../stt/model-registry').list()
  .find((r) => r.engine === 'webgpu' && r.legacyNames && !r.bundled);
if (!V2_ROW) throw new Error('model-store: the registry has no legacy-named WebGPU row');

/**
 * Where the assets are published. Overridable so an air-gapped or
 * firewalled deployment can point at its own mirror without a rebuild, since the
 * files are static and content-identical wherever they are served from.
 */
const DEFAULT_BASE = process.env.MVP_MODEL_BASE
  || (V2_ROW.mirror.base ? V2_ROW.mirror.base : `${RELEASE_ROOT}/${V2_ROW.mirror.tag}`);

/**
 * Store name of one upstream file.
 *
 * GPU models are served flat from the models root, so a second model's
 * vocabulary file (93,939 B) must not overwrite the v2 one (10,409 B): they get a
 * `<storeKey>__` prefix. An empty storeKey is the legacy v2 shape and keeps the
 * upstream name byte-for-byte. CPU models are never served; each gets its own
 * folder with upstream names, because ONNX graphs name their weight file.
 *
 * Names use `/` everywhere, including for CPU folders, so a record written on
 * one OS means the same on another; `storePath` converts at the filesystem edge.
 */
function storeName(row, upstream) {
  assertSafeUpstream(row, upstream);
  if (row.engine === 'local') {
    if (!row.storeKey) throw new Error(`model row ${row.id}: a CPU model needs a storeKey (its folder name)`);
    // Upstream subfolders are kept under the model's folder: a graph names its
    // weight file relative to itself.
    return `cpu/${row.storeKey}/${upstream}`;
  }
  // Served flat: a subfolder is folded into the name, like the storeKey prefix.
  const flat = upstream.split('/').join('__');
  return row.storeKey ? `${row.storeKey}__${flat}` : flat;
}

/** An upstream file path is plain `/`-separated segments: never `..`, empty, backslash or NUL. */
function assertSafeUpstream(row, upstream) {
  const ok = typeof upstream === 'string' && upstream.length > 0
    && upstream.split('/').every((seg) => seg && seg !== '.' && seg !== '..' && !/[\\\0]/.test(seg));
  if (!ok) throw new Error(`model row ${row?.id}: unsafe file name ${JSON.stringify(String(upstream).slice(0, 80))}`);
}

/**
 * A relative upstream path as URL path text: each segment percent-encoded, the
 * `/` between segments kept, so a file in a repo subfolder or with a space or `#`
 * in its name reaches the right URL.
 */
function encodePath(p) {
  return String(p).split('/').map(encodeURIComponent).join('/');
}

/** Absolute path of a store name (forward-slash, relative to the models root). */
function storePath(dir, name) {
  return path.join(dir, ...String(name).split('/'));
}

/**
 * THE ONE PLACE a registry row's shape is read (plan §2): `variants.<v>.files[]`
 * of `{name, key|arg, bytes, sha256, parts?}`. Everything below works on the
 * manifest this returns — `{ <variant>: [{name (store), upstream, bytes, sha256,
 * key, arg, parts}] }` — which is the same shape MANIFEST has always had, with
 * store names that may differ from upstream names.
 */
function manifestFromRow(row) {
  if (!row || typeof row !== 'object' || !row.variants) throw new Error('manifestFromRow: row has no variants');
  const manifest = {};
  for (const [variant, spec] of Object.entries(row.variants)) {
    manifest[variant] = (spec.files || []).map((f) => ({
      name: storeName(row, f.name),
      upstream: f.name,
      bytes: f.bytes,
      sha256: f.sha256 || null,
      ...(f.key ? { key: f.key } : {}),
      ...(f.arg ? { arg: f.arg } : {}),
      ...(Array.isArray(f.parts) ? { parts: f.parts } : {}),
    }));
  }
  return manifest;
}

/**
 * The archive a variant is published in, or null when its files are published one
 * by one. An archive row names one `.tar.bz2` (url, bytes, sha256) and the files
 * to take out of it (`files`, their names under the archive's top folder `root`,
 * `strip` leading segments dropped). The registry validates the shape.
 */
function archiveFromRow(row, variant) {
  const a = row?.variants?.[variant]?.archive;
  if (!a || typeof a !== 'object') return null;
  return {
    url: a.url, bytes: a.bytes, sha256: a.sha256 || null, format: a.format, strip: a.strip ?? 0,
    root: a.root || '', files: Array.isArray(a.files) ? a.files.slice() : [],
  };
}

/** Does any variant of this row come as an archive? Returns that archive's url, else null. */
function archiveUrlOf(row) {
  for (const v of Object.keys(row?.variants || {})) {
    const a = archiveFromRow(row, v);
    if (a && a.url) return a.url;
  }
  return null;
}

/**
 * What each v2 encoder variant needs on disk, read from the registry row (the
 * one place the sizes and names are written). `bytes` is the authority for "is
 * this file already complete": it is checked on every launch, so a truncated or
 * antivirus-mangled file self-heals instead of failing to load forever. The
 * shape is the one this table has always had, `{name, bytes, key, parts?}`;
 * fp32's weights are an external sidecar over GitHub's 2 GB asset cap, so they
 * are published as `parts`.
 */
const MANIFEST = Object.fromEntries(Object.entries(manifestFromRow(V2_ROW)).map(([variant, files]) => [
  variant,
  files.map((f) => ({ name: f.name, bytes: f.bytes, key: f.key, ...(f.parts ? { parts: f.parts } : {}) })),
]));

/** The reason shown when a row has no download source. */
const NOT_MIRRORED = 'not mirrored yet: run npm run mirror-model';
const HF_ROOT = 'https://huggingface.co';

const isV2Row = (row) => Boolean(row) && row.id === V2_ROW.id;

/**
 * Where a row's files come from (decision M1):
 *   - 'mirror'      the row's own mirror (a release tag or base URL), or a custom
 *                   MVP_MODEL_BASE;
 *   - 'huggingface' no mirror, but a pinned upstream revision: the files come from
 *                   that exact revision;
 *   - 'none'        neither. The row cannot be installed or fetched.
 * Never the v2 release for a row that is not the v2 row.
 *
 * @returns {{kind: 'mirror'|'huggingface'|'none', base: string|null, reason: string|null}}
 */
function sourceFor(row) {
  // A model published as one archive is fetched from that archive, whatever mirror is set.
  const archiveUrl = archiveUrlOf(row);
  if (archiveUrl) return { kind: 'archive', base: archiveUrl, reason: 'official sherpa-onnx release archive' };
  const env = process.env.MVP_MODEL_BASE;
  // The v2 row's files are flat under the base, as they always have been. Any other
  // row gets its own folder, so two models' same-named files never collide.
  if (env) {
    const sub = isV2Row(row) || !row ? '' : `/${row.mirror?.tag || row.storeKey || row.id}`;
    return { kind: 'mirror', base: `${env}${sub}`, reason: null };
  }
  if (row?.mirror?.base) return { kind: 'mirror', base: row.mirror.base, reason: null };
  if (row?.mirror?.tag) return { kind: 'mirror', base: `${RELEASE_ROOT}/${row.mirror.tag}`, reason: null };
  if (!row) return { kind: 'mirror', base: DEFAULT_BASE, reason: null };
  const up = row.upstream;
  if (up && typeof up.repo === 'string' && up.repo && typeof up.revision === 'string' && up.revision) {
    return { kind: 'huggingface', base: `${HF_ROOT}/${up.repo}/resolve/${up.revision}`, reason: null };
  }
  return { kind: 'none', base: null, reason: NOT_MIRRORED };
}

/**
 * Base URL the row's files are fetched from, or null when it has no source.
 * An explicit `override` (tests, callers that already chose) wins; otherwise see
 * sourceFor. Never falls back to the v2 release for a row that is not the v2 row.
 */
function baseFor(row, override) {
  if (override) return override;
  return sourceFor(row).base;
}

/**
 * The URL(s) of one manifest file: `{url}` for a single file, `{parts}` for a
 * file the mirror publishes in pieces. Parts exist only because GitHub caps a
 * release asset at 2 GB; Hugging Face serves the whole file under its own name.
 */
function sourceUrls(row, f, source) {
  const base = source.base;
  if (source.kind !== 'huggingface' && Array.isArray(f.parts)) return { parts: f.parts.map((p) => `${base}/${encodePath(p)}`) };
  return { url: `${base}/${encodePath(f.upstream ?? f.name)}` };
}

/** A file counts as present when it has its recorded size, or, size unknown, when it is not empty. */
const sizeOk = (size, bytes) => (typeof bytes === 'number' ? size === bytes : size > 0);

/** The size on disk of a store file, or null. */
function sizeOnDisk(dir, name) {
  try { return fs.statSync(storePath(dir, name)).size; } catch { return null; }
}

/**
 * Every store name some install record lists, except the ones in `exclude`
 * (record keys). A file is deletable only when it is not in this set: two models
 * (or two variants) may share one.
 *
 * @param {Object<string, {files: {store: string}[]}>} records  key -> record
 */
function recordedNames(records, exclude = []) {
  const skip = new Set(exclude);
  const names = new Set();
  for (const [key, rec] of Object.entries(records || {})) {
    if (skip.has(key)) continue;
    for (const f of rec?.files || []) names.add(f.store);
  }
  return names;
}

/**
 * The directory holding model blobs.
 *
 * Deliberately NOT userData. See the header — Roaming profiles sync it.
 */
function modelDir({ localAppData = process.env.LOCALAPPDATA, fallbackDir } = {}) {
  const base = localAppData || fallbackDir;
  if (!base) throw new Error('modelDir: no local application data directory available');
  return path.join(base, 'mvp-echo-toolbar', 'models');
}

/** Is every file for `variant` present at its expected size? */
function isComplete(variant, dir, manifest = MANIFEST) {
  const files = manifest[variant];
  if (!files) return false;
  return files.every((f) => {
    try {
      return sizeOk(fs.statSync(storePath(dir, f.name)).size, f.bytes);
    } catch {
      return false;
    }
  });
}

/**
 * Delete every variant that is not `keep`. fp16 is never deleted: a GPU probe
 * that flips between variants would re-download it every time.
 *
 * At 1.2GB each, leaving the old one behind after a switch silently doubles
 * disk use — and a machine that moves fp32 -> fp16 has no further use for the
 * files it just stopped loading.
 */
function pruneOtherVariants(keep, dir, manifest = MANIFEST, { protect = new Set() } = {}) {
  const wanted = new Set([...(manifest[keep] || []), ...(manifest.fp16 || [])].map((f) => f.name));
  const removed = [];
  for (const variant of Object.keys(manifest)) {
    if (variant === keep) continue;
    for (const f of manifest[variant]) {
      if (wanted.has(f.name)) continue; // shared between variants (decoder, vocab)
      if (protect.has(f.name)) continue; // another record (model or variant) lists it
      const p = storePath(dir, f.name);
      try {
        if (fs.existsSync(p)) { fs.rmSync(p, { force: true }); removed.push(f.name); }
      } catch { /* a file we cannot delete is not a reason to fail the load */ }
    }
  }
  return removed;
}

/**
 * Delete the other variants, called only once `loaded` has loaded from this
 * store in this session. Pruning on download alone could remove the variant
 * that works in favour of one that then fails to load.
 *
 * Does nothing while any download is writing into the directory.
 *
 * Scoped: `manifest` is ONE model's variants, so another model's files are never
 * candidates; `opts.protect` (see recordedNames) additionally spares any file a
 * record of another model or variant lists.
 */
function pruneAfterLoad(loaded, dir, manifest = MANIFEST, opts = {}) {
  if (!Object.hasOwn(manifest, loaded)) return [];
  if (inFlight.size > 0 || !isComplete(loaded, dir, manifest)) return [];
  return pruneOtherVariants(loaded, dir, manifest, opts);
}

/** Longest the store stays quiet while bytes are still arriving. */
const PROGRESS_HEARTBEAT_MS = 1000;

/**
 * Throttle progress at its source (MP-10): the downloader reports every network
 * chunk, about 19,000 per model, and each one became an IPC broadcast to every
 * window.
 *
 * A message goes out on a new whole percent, once per heartbeat while only bytes
 * move (the renderer rearms its model:ensure deadline on them), and always for
 * the final byte.
 */
function throttleProgress(emit, now) {
  let last = null;
  let lastAt = 0;
  return (progress) => {
    if (last && progress.loaded === last.loaded) return;
    const at = now();
    if (last && progress.pct === last.pct && progress.loaded < progress.total
        && at - lastAt < PROGRESS_HEARTBEAT_MS) return;
    last = progress;
    lastAt = at;
    emit(progress);
  };
}

/**
 * Ensure every file for `variant` is on disk, then return the URL map that
 * `ParakeetModel.fromUrls` expects — pointing at the local loopback server, not
 * the network.
 *
 * Downloading is skipped entirely when the files are already present and the
 * right size, which is the whole point: one download per machine, ever.
 */
/**
 * In-flight ensures, keyed by variant.
 *
 * Windows found this: three overlapping calls raced on the same `.part` file
 * and all three failed — EPERM on open, EPERM on rename, ENOENT on stat — because
 * Windows will not rename or reopen a file another handle holds. POSIX permits
 * all of it and silently produces a corrupt file instead, which is worse.
 *
 * They overlap because the caller's re-entry guard keys on
 * orchestrator.isLoading(), which is only true AFTER this resolves. Rather than
 * rely on every caller guarding correctly, the download is single-flight here:
 * concurrent callers for the same variant share one download and one result.
 */
const inFlight = new Map();

/**
 * `ensureModel(variant)` is the v2 shim and stays as is. For any other model pass
 * `{ row }` (a registry row): the manifest, store names and URLs come from it,
 * and single-flight is per `modelId/variant`.
 */
async function ensureModel(variant, opts = {}) {
  const key = `${opts.row?.id ?? ''}/${variant}`;
  const pending = inFlight.get(key);
  if (pending) return pending;

  const run = _ensureModel(variant, opts)
    // Cleared on BOTH paths: caching a rejection would make one network blip
    // permanent for the life of the process.
    .finally(() => { inFlight.delete(key); });

  inFlight.set(key, run);
  return run;
}

async function _ensureModel(variant, opts = {}) {
  const {
    dir = modelDir(opts),
    row = null,
    fetchImpl,
    onProgress,
    connections = 8,
    signal,
    /**
     * How a file on disk becomes a URL the renderer may fetch — supplied by the
     * loopback server, which owns the port and the per-session token.
     *
     * There is deliberately NO default. This used to build `model://models/<f>`
     * itself, and that shape cannot work: Chromium refuses a cross-origin fetch
     * from a `file://` document to any scheme outside chrome / chrome-extension
     * / chrome-untrusted / data / http / https. A default here would let a
     * caller that forgot to start the server ship URLs that fail at load time,
     * deep inside ORT, in the shape of a "capability" error. See model-server.js.
     */
    urlFor,
    // Injected so the orchestration is testable without moving gigabytes.
    download = downloadFile,
    downloadMulti = downloadParts,
    // Injected so tests can declare byte-sized files instead of writing
    // gigabytes to disk to exercise a size check.
    manifest = row ? manifestFromRow(row) : MANIFEST,
    now = Date.now,
  } = opts;

  const files = manifest[variant];
  if (!files) throw new Error(`unknown model variant: ${variant}`);
  // Checked BEFORE any download, not after: finding out the URLs cannot be built
  // is worth knowing before moving 1.2GB, not once it is already on disk.
  if (typeof urlFor !== 'function') {
    throw new Error('ensureModel: urlFor is required — the model server must be started first');
  }

  fs.mkdirSync(dir, { recursive: true });

  const source = opts.base ? { kind: 'mirror', base: opts.base }
    : row ? sourceFor(row) : { kind: 'mirror', base: DEFAULT_BASE };
  const total = files.reduce((n, f) => n + (f.bytes || 0), 0);
  let done = 0;
  const emit = throttleProgress((p) => onProgress?.(p), now);
  const pctOf = (loaded) => (total ? Math.min(100, Math.round((loaded / total) * 100)) : 0);

  for (const f of files) {
    const dest = storePath(dir, f.name);
    const report = ({ loaded }) => emit({
      file: f.name,
      loaded: done + loaded,
      total,
      pct: pctOf(done + loaded),
    });

    // Size not recorded: what is on disk and not empty is accepted, with no request.
    const present = sizeOnDisk(dir, f.name);
    const complete = present !== null && sizeOk(present, f.bytes);
    if (complete && typeof f.bytes !== 'number') {
      done += present;
      continue;
    }
    // From here the file may have to be fetched: a row with no source cannot do that.
    if (source.kind === 'none') {
      if (complete) { done += present; continue; }
      throw Object.assign(new Error(`${row.id}: ${source.reason}`), { code: 'NOT_MIRRORED' });
    }

    const where = sourceUrls(row, f, source);
    const common = { fetchImpl, onProgress: report, expectedBytes: f.bytes, connections, sha256: f.sha256 || null, signal };
    if (where.parts) await downloadMulti(where.parts, dest, common);
    else await download(where.url, dest, common);
    done += f.bytes || sizeOnDisk(dir, f.name) || 0;
  }

  // Nothing is deleted here. Bytes on disk are not yet a model that loads: see
  // pruneAfterLoad.
  const urls = {};
  for (const f of files) urls[f.key] = urlFor(f.name);

  // fromUrls derives the external-data path as `filenames.encoder + '.data'`.
  // Without filenames it attaches no external data at all and the fp32 session
  // loads a graph with no weights — which fails late and obscurely.
  // These stay the UPSTREAM names even when the store name carries a prefix:
  // parakeet.js derives the `.data` sidecar from them.
  // Basename only: the graph names its `.data` file relative to itself, so a repo
  // subfolder is not part of the name parakeet.js must mount the weights under.
  const upstreamOf = (f) => f && path.posix.basename(f.upstream ?? f.name);
  const filenames = {
    encoder: upstreamOf(files.find((f) => f.key === 'encoderUrl')),
    decoder: upstreamOf(files.find((f) => f.key === 'decoderUrl')),
  };

  return { dir, urls, filenames, bytes: total };
}

module.exports = {
  MANIFEST, DEFAULT_BASE, RELEASE_ROOT, modelDir, isComplete, pruneOtherVariants, pruneAfterLoad, ensureModel,
  manifestFromRow, archiveFromRow, archiveUrlOf, storeName, storePath, baseFor, sourceFor, sourceUrls, sizeOk, sizeOnDisk, NOT_MIRRORED,
  recordedNames, throttleProgress, encodePath,
};
