/**
 * Fake archives for the local app check: for every registry variant published as ONE
 * archive (`variants.<v>.archive`, a `.tar.bz2`), build a tiny real tar.bz2 that holds
 * the variant's (already scaled) files under the archive's top folder, plus a decoy
 * member the installer must NOT extract. The scaled registry row's archive
 * descriptor is rewritten to the generated archive's size and sha256; its URL is left
 * alone (the harness routes that exact URL to loopback in the app's fetch seam, see
 * scripts/app-check-main.js).
 *
 * Needs the system `tar` with bzip2 support (GNU tar + bzip2 on Linux). CommonJS, no Electron.
 */
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { contentFor } = require('./fake-model-host.js');

/** The file name an archive URL ends in: the host serves it under `<base>/archive/<name>`. */
const archiveName = (url) => path.posix.basename(new URL(url).pathname);

/** Build one tar.bz2 holding `<root>/<name>` for each file, deterministic (sorted, mtime 0, owner 0). */
function buildArchive({ root, files }) {
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'mvp-fake-archive-'));
  try {
    const top = path.join(stage, 'src', root || 'top');
    fs.mkdirSync(top, { recursive: true });
    for (const f of files) {
      fs.mkdirSync(path.dirname(path.join(top, f.name)), { recursive: true });
      fs.writeFileSync(path.join(top, f.name), contentFor(f.name, f.bytes));
    }
    fs.writeFileSync(path.join(top, 'README.decoy'), 'a member the installer must not extract\n');
    const out = path.join(stage, 'a.tar.bz2');
    const r = spawnSync('tar', [
      '--sort=name', '--mtime=@0', '--owner=0', '--group=0', '--numeric-owner',
      '-cjf', out, '-C', path.join(stage, 'src'), root || 'top',
    ], { encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`fake-archive: tar failed: ${(r.stderr || r.error || '').toString().trim()}`);
    return fs.readFileSync(out);
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}

/**
 * Rewrite the archive descriptors of a SCALED registry document in place.
 * @param {object} doc  scaleDoc(...) output
 * @returns {{blobs: Map<string, {rowId: string, variant: string, content: Buffer}>}} by archive file name
 */
function scaleArchives(doc) {
  const blobs = new Map();
  for (const row of doc.models) {
    for (const [variant, spec] of Object.entries(row.variants || {})) {
      const a = spec.archive;
      if (!a) continue;
      const content = buildArchive({ root: a.root, files: spec.files || [] });
      a.bytes = content.length;
      a.sha256 = crypto.createHash('sha256').update(content).digest('hex');
      blobs.set(archiveName(a.url), { rowId: row.id, variant, content });
    }
  }
  return { blobs };
}

/** Every archive URL in a registry document (real https URLs). */
const archiveUrls = (doc) => doc.models.flatMap((row) => Object.values(row.variants || {}).map((s) => s.archive?.url).filter(Boolean));

module.exports = { scaleArchives, buildArchive, archiveName, archiveUrls };
