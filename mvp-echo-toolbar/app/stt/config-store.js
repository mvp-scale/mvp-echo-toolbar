/**
 * Reading a persisted config without letting a damaged one be destroyed.
 */
const fs = require('fs');
const { readJsonWithBackup } = require('./atomic-json');
const { log } = require('../main/logger');

/**
 * readJsonWithBackup, plus: a damaged file is copied to `<file>.corrupt` first,
 * so a later save cannot take the only copy of what was in it (an API key, say).
 *
 * @returns {{value: object|null, source: 'file'|'backup'|'missing'|'corrupt'|'unreadable'}}
 */
function loadConfigJson(file, label) {
  const result = readJsonWithBackup(file);
  if (result.source === 'unreadable') log(`${label} cannot be read right now; leaving it as it is`);
  if (result.source === 'backup' || result.source === 'corrupt') {
    try {
      fs.copyFileSync(file, `${file}.corrupt`);
    } catch (error) {
      log(`${label}: could not keep a copy of the damaged file:`, error.message);
    }
    log(result.source === 'backup'
      ? `${label} is damaged; using the last good copy`
      : `${label} is damaged and there is no good copy (kept as ${file}.corrupt)`);
  }
  return result;
}

/** Changes whenever the file does (an atomic save replaces it: new inode). */
function fileStamp(file) {
  try {
    const s = fs.statSync(file);
    return `${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}`;
  } catch {
    return null;
  }
}

/**
 * loadConfigJson that reads the file only when it has changed. `fresh` is true
 * when this call read it. A missing or unreadable file is asked again each time.
 *
 * @returns {() => {value: object|null, source: string, fresh: boolean}}
 */
function createConfigReader(file, label) {
  let cached = null;
  return () => {
    const stamp = fileStamp(file);
    if (cached && stamp !== null && cached.stamp === stamp) {
      return { value: structuredClone(cached.value), source: cached.source, fresh: false };
    }
    const { value, source } = loadConfigJson(file, label);
    cached = stamp !== null && value ? { stamp, value: structuredClone(value), source } : null;
    return { value, source, fresh: true };
  };
}

module.exports = { loadConfigJson, createConfigReader };
