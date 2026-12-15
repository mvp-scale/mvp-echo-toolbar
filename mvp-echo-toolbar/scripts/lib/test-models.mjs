/**
 * Model cache for the local test chain: puts a registry row's files in
 * $HOME/.cache/mvp-echo-test-models (never inside the repo), downloading from the
 * row's own pinned source and checking size + sha256 from the registry.
 *
 * The URLs, store names and the downloader are the app's (model-store.js,
 * model-downloader.js); this file only adds the cache location, the "refuse
 * without a source / without a hash" rules and seeding from a local copy.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

export const CACHE_DIR_NAME = 'mvp-echo-test-models';

/** The cache root: MVP_TEST_MODELS_DIR, else $HOME/.cache/mvp-echo-test-models. */
export function cacheRoot(env = process.env, home = os.homedir()) {
  return env.MVP_TEST_MODELS_DIR || path.join(home, '.cache', CACHE_DIR_NAME);
}

/** The app's pieces, loaded lazily so a unit test can inject fakes instead. */
function appDeps() {
  const store = require('../../app/main/model-store');
  const dl = require('../../app/main/model-downloader');
  const arch = require('../../app/main/model-archive');
  return {
    archiveFromRow: store.archiveFromRow,
    installFromArchive: arch.installFromArchive,
    manifestFromRow: store.manifestFromRow,
    sourceFor: store.sourceFor,
    sourceUrls: store.sourceUrls,
    downloadFile: dl.downloadFile,
    sha256File: dl.sha256File,
  };
}

/**
 * Every file of a row's variant: store name, upstream name, size, hash, absolute
 * destination under `root`.
 */
export function planFiles(row, variant, root, deps = appDeps()) {
  const manifest = deps.manifestFromRow(row);
  const files = manifest[variant];
  if (!files) return { ok: false, reason: `no variant "${variant}"` };
  return {
    ok: true,
    files: files.map((f) => ({
      store: f.name,
      upstream: f.upstream,
      bytes: f.bytes,
      sha256: f.sha256,
      dest: path.join(root, ...f.name.split('/')),
    })),
  };
}

/** 'ok' | 'missing' | 'wrong-size' for one planned file (size is what the app checks on launch). */
export function fileState(entry, statImpl = fs.statSync) {
  let size;
  try { size = statImpl(entry.dest).size; } catch { return 'missing'; }
  if (typeof entry.bytes === 'number') return size === entry.bytes ? 'ok' : 'wrong-size';
  return size > 0 ? 'ok' : 'missing';
}

/**
 * Make sure every file of the row is in the cache.
 *
 * @param {object} row  a registry row
 * @param {object} o
 * @param {string} o.root                   cache root
 * @param {string} [o.variant]              default: the row's defaultVariant
 * @param {string} [o.seedDir]              a folder with the same upstream file names; copied only when the sha256 matches
 * @param {Function} [o.fetchImpl]          default: global fetch
 * @param {Function} [o.log]                progress lines (file names and sizes only)
 * @param {object} [o.deps]                 fakes for tests: manifestFromRow, sourceFor, sourceUrls, downloadFile, sha256File, archiveFromRow, installFromArchive, extract
 * @returns {Promise<{ok: true, fetched: string[], seeded: string[], reused: string[]} | {ok: false, reason: string}>}
 */
export async function ensureModel(row, o = {}) {
  const {
    root, seedDir = null, fetchImpl = globalThis.fetch, log = () => {},
  } = o;
  const deps = o.deps || appDeps();
  const variant = o.variant || row.defaultVariant;
  if (!root) return { ok: false, reason: 'no cache root' };
  if (!variant) return { ok: false, reason: 'row has no variant to install' };

  const plan = planFiles(row, variant, root, deps);
  if (!plan.ok) return plan;
  const missing = plan.files.filter((f) => fileState(f) !== 'ok');
  const out = { ok: true, fetched: [], seeded: [], reused: plan.files.filter((f) => !missing.includes(f)).map((f) => f.upstream) };
  if (!missing.length) return out;

  // A row published as one archive goes through the app's own archive installer (download, sha256,
  // extract only the listed files, verify each, move into place): the same code path as a user install.
  const archive = deps.archiveFromRow ? deps.archiveFromRow(row, variant) : null;
  if (archive) {
    const files = plan.files.map((f) => ({ name: f.store, upstream: f.upstream, bytes: f.bytes, sha256: f.sha256 }));
    log(`install ${row.id} from its archive (${archive.bytes} bytes)`);
    try {
      await deps.installFromArchive({
        root, row, files, archive, download: deps.downloadFile, fetchImpl, log,
        ...(deps.extract ? { extract: deps.extract } : {}),
      });
    } catch (err) {
      return { ok: false, reason: `archive install of ${row.id} failed: ${String(err && err.message).slice(0, 160)}` };
    }
    for (const f of plan.files) if (fileState(f) !== 'ok') return { ok: false, reason: `${f.upstream}: wrong size after the archive install` };
    return { ok: true, fetched: plan.files.map((f) => f.upstream), seeded: [], reused: [] };
  }

  const source = deps.sourceFor(row);
  if (!source || source.kind === 'none' || !source.base) {
    return { ok: false, reason: `row has no download source (${(source && source.reason) || 'none pinned'}): refusing to guess` };
  }
  const unhashed = missing.filter((f) => !f.sha256);
  if (unhashed.length) {
    return { ok: false, reason: `no sha256 in the registry for ${unhashed.map((f) => f.upstream).join(', ')}: refusing an unverified download` };
  }

  for (const f of missing) {
    fs.mkdirSync(path.dirname(f.dest), { recursive: true });
    const seeded = seedDir && await trySeed(f, seedDir, deps, log);
    if (seeded) { out.seeded.push(f.upstream); continue; }
    const where = deps.sourceUrls(row, f, source);
    if (!where.url) return { ok: false, reason: `${f.upstream}: only a multi-part source exists; not supported here` };
    log(`download ${f.upstream} (${f.bytes} bytes) from ${source.kind}`);
    try {
      await deps.downloadFile(where.url, f.dest, { expectedBytes: f.bytes, sha256: f.sha256, fetchImpl });
    } catch (err) {
      return { ok: false, reason: `download of ${f.upstream} failed: ${String(err && err.message).slice(0, 120)}` };
    }
    if (fileState(f) !== 'ok') return { ok: false, reason: `${f.upstream}: wrong size after download` };
    out.fetched.push(f.upstream);
  }
  return out;
}

/** Copy `<seedDir>/<upstream>` to the destination iff it has the registry's sha256. */
async function trySeed(f, seedDir, deps, log) {
  const src = path.join(seedDir, f.upstream);
  try {
    if (fs.statSync(src).size !== f.bytes) return false;
  } catch { return false; }
  const have = await (deps.sha256File || sha256Of)(src);
  if (have !== f.sha256) { log(`seed ${f.upstream}: sha256 differs, not used`); return false; }
  const part = `${f.dest}.part`;
  fs.copyFileSync(src, part);
  fs.renameSync(part, f.dest);
  log(`seeded ${f.upstream} from ${seedDir}`);
  return true;
}

async function sha256Of(file) {
  const h = crypto.createHash('sha256');
  await new Promise((resolve, reject) => {
    fs.createReadStream(file).on('data', (d) => h.update(d)).on('end', resolve).on('error', reject);
  });
  return h.digest('hex');
}
