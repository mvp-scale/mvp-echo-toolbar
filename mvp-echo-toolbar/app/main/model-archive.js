/**
 * Installing a model that is published as ONE archive (a `.tar.bz2`), not as
 * separate files: download the archive, check its sha256, extract ONLY the files
 * the registry lists, check each one (size, sha256), then move them into the
 * models root. Used by the installer and by the local test chain, so both run the
 * same code.
 *
 * Rules:
 *  - Nothing partial ever sits in the models root. The archive and its extraction
 *    live in a temp folder INSIDE the root (same drive, so the final move is a
 *    rename); a file reaches its final name only after every file is verified.
 *  - Only the listed members are extracted, each by its exact name under the
 *    archive's top folder, so an archive cannot place anything else. An extracted
 *    file must be a plain file (not a link) of the recorded size.
 *  - A failure leaves the models root exactly as it was: the temp folder goes, a
 *    working model is never touched before the new files are proven.
 *  - The system `tar` does the extraction (Windows 11 ships bsdtar as
 *    `System32\tar.exe`, which reads bz2). The extractor is injectable.
 */

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { storePath } = require('./model-store');
const { sha256File } = require('./model-downloader');

const TMP_PREFIX = '.archive-';
const STDERR_MAX = 300;

/** Error with a machine code: 'EXTRACT_FAILED' (tar or content check) or the downloader's own. */
function archiveError(message, code = 'EXTRACT_FAILED') {
  return Object.assign(new Error(message), { code });
}

/** Windows 11's own bsdtar when present (a `tar` earlier on PATH may be GNU tar, which misreads `C:`), else `tar`. */
function defaultTarBin(platform = process.platform, env = process.env, exists = fs.existsSync) {
  if (platform === 'win32') {
    const sys = path.join(env.SystemRoot || env.windir || 'C:\\Windows', 'System32', 'tar.exe');
    if (exists(sys)) return sys;
  }
  return 'tar';
}

/**
 * Extract the listed members of `archive` into the empty folder `dest`, dropping
 * `strip` leading path segments.
 *
 * @param {object} o
 * @param {string}   o.archive
 * @param {string}   o.dest
 * @param {number}   o.strip
 * @param {string[]} o.members  full member names inside the archive (before stripping)
 * @param {AbortSignal} [o.signal]
 * @param {string}   [o.tarBin] [o.spawnImpl]
 * @returns {Promise<void>} rejects with code EXTRACT_FAILED
 */
function extractWithTar({ archive, dest, strip, members, signal, tarBin = defaultTarBin(), spawnImpl = spawn }) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason || archiveError('extraction cancelled', 'CANCELLED')); return; }
    const args = ['-xf', archive, '-C', dest, `--strip-components=${strip}`, ...members];
    let child;
    try { child = spawnImpl(tarBin, args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] }); } catch (e) {
      reject(archiveError(`could not start tar: ${e.message}`)); return;
    }
    let stderr = '';
    child.stderr?.on('data', (d) => { if (stderr.length < 2000) stderr += d; });
    const onAbort = () => { try { child.kill(); } catch { /* already gone */ } };
    signal?.addEventListener('abort', onAbort, { once: true });
    const done = () => signal?.removeEventListener('abort', onAbort);
    child.on('error', (e) => { done(); reject(archiveError(`could not run tar: ${e.message}`)); });
    child.on('close', (code) => {
      done();
      if (signal?.aborted) { reject(signal.reason || archiveError('extraction cancelled', 'CANCELLED')); return; }
      if (code === 0) { resolve(); return; }
      const why = stderr.replace(/\s+/g, ' ').trim().slice(0, STDERR_MAX);
      reject(archiveError(`tar exited with code ${code}${why ? `: ${why}` : ''}`));
    });
  });
}

/** Remove leftover temp folders of this model (a killed run); never anything else. */
function sweepTemp(root, storeKey) {
  let names = [];
  try { names = fs.readdirSync(root); } catch { return; }
  for (const n of names) {
    if (n.startsWith(`${TMP_PREFIX}${storeKey}-`)) {
      try { fs.rmSync(path.join(root, n), { recursive: true, force: true }); } catch { /* best effort */ }
    }
  }
}

/** The member name of one file inside the archive: `<root>/<name>`. */
const memberOf = (archive, upstream) => (archive.root ? `${archive.root}/${upstream}` : upstream);

/**
 * @param {object} o
 * @param {string} o.root        models root
 * @param {object} o.row         registry row (storeKey)
 * @param {object[]} o.files     manifestFromRow(row)[variant]: {name (store), upstream, bytes, sha256}
 * @param {object} o.archive     archiveFromRow(row, variant)
 * @param {Function} o.download  downloadFile-shaped
 * @param {Function} [o.extract] extractWithTar-shaped
 * @param {Function} [o.hashFile]
 * @param {Function} [o.fetchImpl] [o.onProgress] [o.connections] [o.log]
 * @param {AbortSignal} [o.signal]
 * @returns {Promise<{moved: string[]}>}  rejects (download errors keep their own code; content errors are EXTRACT_FAILED / SHA_MISMATCH)
 */
async function installFromArchive(o) {
  const {
    root, row, files, archive, download, extract = extractWithTar, hashFile = sha256File,
    fetchImpl, onProgress, connections = 8, signal, log = () => {},
  } = o;
  fs.mkdirSync(root, { recursive: true });
  sweepTemp(root, row.storeKey);
  const tmp = fs.mkdtempSync(path.join(root, `${TMP_PREFIX}${row.storeKey}-`));
  try {
    const archivePath = path.join(tmp, 'archive');
    const outDir = path.join(tmp, 'out');
    fs.mkdirSync(outDir);

    log(`downloading archive ${archive.bytes} bytes`);
    await download(archive.url, archivePath, {
      fetchImpl, onProgress, expectedBytes: archive.bytes, connections, sha256: archive.sha256 || null, signal,
    });
    if (signal?.aborted) throw signal.reason || archiveError('cancelled', 'CANCELLED');

    log('extracting listed files');
    await extract({
      archive: archivePath, dest: outDir, strip: archive.strip,
      members: files.map((f) => memberOf(archive, f.upstream)), signal,
    });

    // Prove every file before any of them is moved into place.
    const real = fs.realpathSync(outDir);
    for (const f of files) {
      const p = path.join(outDir, ...f.upstream.split('/'));
      let st;
      try { st = fs.lstatSync(p); } catch { throw archiveError(`the archive has no ${f.upstream}`); }
      if (!st.isFile()) throw archiveError(`${f.upstream} in the archive is not a plain file`);
      if (!fs.realpathSync(p).startsWith(real + path.sep)) throw archiveError(`${f.upstream} resolved outside the extraction folder`);
      if (typeof f.bytes === 'number' && st.size !== f.bytes) {
        throw archiveError(`${f.upstream} in the archive is ${st.size} bytes, expected ${f.bytes}`);
      }
      if (f.sha256 && (await hashFile(p)).toLowerCase() !== f.sha256.toLowerCase()) {
        throw archiveError(`${f.upstream} in the archive failed its sha256 check`, 'SHA_MISMATCH');
      }
    }

    const moved = [];
    for (const f of files) {
      const dest = storePath(root, f.name);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.renameSync(path.join(outDir, ...f.upstream.split('/')), dest);
      moved.push(f.name);
    }
    return { moved };
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* best effort */ }
  }
}

module.exports = { installFromArchive, extractWithTar, defaultTarBin, sweepTemp, memberOf, archiveError, TMP_PREFIX };
