/**
 * Config files that survive a crash mid-write (EN-03, MP-20).
 *
 * Write: temp file, fsync, rename over the target. The previous good content is
 * kept as `<file>.bak`. Read: the file, else the backup, else say it is corrupt
 * — "corrupt" and "missing" are different answers, and only "missing" means
 * first run. A file that cannot be read (a scanner's lock, permissions) is a
 * third thing: unknown. It is never written over.
 *
 * Copies never outlive a secret: see SECRET_KEYS.
 */
const fs = require('fs');

const RENAME_ATTEMPTS = 4;
const RENAME_RETRY_MS = 25;
const READ_ATTEMPTS = 4;
const READ_RETRY_MS = 25;
// What Windows returns while a scanner or another handle holds the target.
const BUSY = new Set(['EPERM', 'EACCES', 'EBUSY']);
// The only read errors that mean there is no file.
const ABSENT = new Set(['ENOENT', 'ENOTDIR']);
// Fields whose old value must not remain in any copy once removed or replaced.
const SECRET_KEYS = ['apiKey'];

const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/**
 * `bad` is content that was read and is torn or not an object.
 *
 * @returns {{state: 'good'|'bad'|'absent'|'unreadable', value?: object, code?: string}}
 */
function inspect(file) {
  let text;
  for (let attempt = 1; text === undefined; attempt++) {
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch (error) {
      if (ABSENT.has(error.code)) return { state: 'absent' };
      if (attempt >= READ_ATTEMPTS) return { state: 'unreadable', code: error.code };
      pause(READ_RETRY_MS);
    }
  }
  try {
    const value = JSON.parse(text);
    if (value && typeof value === 'object' && !Array.isArray(value)) return { state: 'good', value };
  } catch (_e) { /* torn */ }
  return { state: 'bad' };
}

function writeDurably(file, text) {
  const fd = fs.openSync(file, 'w');
  try {
    fs.writeFileSync(fd, text);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function renameWithRetry(from, to) {
  for (let attempt = 1; ; attempt++) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (error) {
      if (!BUSY.has(error.code) || attempt >= RENAME_ATTEMPTS) throw error;
      pause(RENAME_RETRY_MS);
    }
  }
}

/** Remove a file. Throws if it is still there. */
function discard(file) {
  try {
    fs.unlinkSync(file);
  } catch (error) {
    if (!ABSENT.has(error.code)) throw error;
  }
}

/**
 * Keep the last good content as `<file>.bak`, with its secrets brought up to the
 * values being saved. Throws only if a backup holding an old secret would stay.
 */
function updateBackup(file, current, value) {
  const bak = `${file}.bak`;
  const secrets = SECRET_KEYS.filter((key) => Object.hasOwn(value, key));
  const holdsOldSecret = (kept) => secrets.some((key) => kept[key] && kept[key] !== value[key]);

  // Only a good file may become the backup, so a torn one never replaces it.
  let source = current.state === 'good' ? current.value : null;
  if (!source && secrets.length) {
    const kept = inspect(bak);
    if (kept.state === 'good' && holdsOldSecret(kept.value)) source = kept.value;
  }

  if (source) {
    const next = { ...source };
    for (const key of secrets) {
      if (Object.hasOwn(next, key)) next[key] = value[key];
    }
    try {
      writeDurably(`${bak}.tmp`, JSON.stringify(next, null, 2));
      renameWithRetry(`${bak}.tmp`, bak);
      return;
    } catch (_e) { /* the previous backup stays, if it is allowed to */ }
  }

  if (!secrets.length) return;
  discard(`${bak}.tmp`);
  const kept = inspect(bak);
  if (kept.state === 'absent') return;
  if (kept.state !== 'good' || holdsOldSecret(kept.value)) discard(bak);
}

/**
 * @returns {string|null} `text` with every secret's value removed, or null when
 * it cannot be sure it found them all.
 */
function redactSecrets(text, replaced) {
  let out = text;
  let found = 0;
  for (const key of SECRET_KEYS) {
    const named = out.split(`"${key}"`).length - 1;
    // A value is removed only where its end is certain: a whole string followed
    // by , } or the end, a string cut off by the end of the file, or null.
    const field = new RegExp(
      `("${key}"\\s*:\\s*)(?:null|"(?:[^"\\\\\\r\\n]|\\\\.)*(?:"|\\\\?$))(?=\\s*(?:[,}]|$))`, 'g');
    let removed = 0;
    out = out.replace(field, (_match, label) => { removed++; return `${label}null`; });
    if (removed !== named) return null;
    found += removed;
  }
  if (!found || replaced.some((old) => old && out.includes(old))) return null;
  return out;
}

/** The kept copy of a damaged file: take the secrets out, or else remove it. */
function scrubDamagedCopy(copy, replaced) {
  let text;
  try {
    text = fs.readFileSync(copy, 'utf8');
  } catch (error) {
    if (!ABSENT.has(error.code)) discard(copy);
    return;
  }
  const redacted = redactSecrets(text, replaced);
  if (redacted === null) {
    discard(copy);
    return;
  }
  try {
    writeDurably(copy, redacted);
  } catch (_e) {
    discard(copy);
  }
}

const unreadable = (file, code) =>
  Object.assign(new Error(`${code}: ${file} cannot be read, so it is not being overwritten`), { code });

/**
 * Throws if the new content could not be put in place, if what is there cannot
 * be read, or if a copy holding an old secret could not be cleared.
 *
 * @param {object} [options]
 * @param {Array<string|null>} [options.replacedSecrets] old values the user has
 *   removed or replaced. When non-empty, `<file>.corrupt` is cleaned as well.
 */
function writeJsonAtomic(file, value, { replacedSecrets = [] } = {}) {
  const current = inspect(file);
  if (current.state === 'unreadable') throw unreadable(file, current.code);
  if (current.state === 'bad') {
    const kept = inspect(`${file}.bak`);
    if (kept.state === 'unreadable') throw unreadable(`${file}.bak`, kept.code);
  }

  const text = JSON.stringify(value, null, 2);
  const tmp = `${file}.tmp`;
  writeDurably(tmp, text);

  // Before the rename: once the file has the new secret, no copy has the old one.
  updateBackup(file, current, value);
  if (replacedSecrets.length) scrubDamagedCopy(`${file}.corrupt`, replacedSecrets);

  try {
    renameWithRetry(tmp, file);
  } catch (error) {
    if (!BUSY.has(error.code)) throw error;
    // Held open for longer than the retries. Write in place; the backup above
    // covers a crash during this.
    writeDurably(file, text);
    try { fs.unlinkSync(tmp); } catch (_e) { /* harmless leftover */ }
  }
}

/**
 * `unreadable` means the answer is not known yet. Its value is the backup's, if
 * that can be read: usable for now, not to be saved over the file.
 *
 * @returns {{value: object|null, source: 'file'|'backup'|'missing'|'corrupt'|'unreadable'}}
 */
function readJsonWithBackup(file) {
  const main = inspect(file);
  if (main.state === 'absent') return { value: null, source: 'missing' };
  if (main.state === 'good') return { value: main.value, source: 'file' };
  const backup = inspect(`${file}.bak`);
  const value = backup.state === 'good' ? backup.value : null;
  if (main.state === 'unreadable' || backup.state === 'unreadable') return { value, source: 'unreadable' };
  return { value, source: value ? 'backup' : 'corrupt' };
}

module.exports = { writeJsonAtomic, readJsonWithBackup };
