/**
 * Install records: what is on disk, per model and variant.
 *
 * One file, `installed.json`, in the models root. It is written with the same
 * atomic writer as engine-state (temp, fsync, rename, `.bak`). It records facts
 * about files; it never records or changes which model is selected.
 *
 *   { schema: 1, records: { "<modelId>/<variant>": {
 *       version, files: [{store, bytes, sha256}], installedAt, source,
 *       verifiedAt, adopted, lastUsedAt, damaged? } } }
 *
 * Nothing here touches the network, and nothing here deletes a model file. All
 * functions return structured results and never throw.
 */

const fs = require('fs');
const path = require('path');
const { writeJsonAtomic, readJsonWithBackup } = require('../stt/atomic-json');

const FILE_NAME = 'installed.json';
const SCHEMA = 1;

const installsPath = (modelsRoot) => path.join(modelsRoot, FILE_NAME);
const recordKey = (modelId, variant) => `${modelId}/${variant}`;
const errText = (e) => (e && e.message) || String(e);

/**
 * Read the records. A missing file is an empty set. A corrupt file with no usable
 * backup is also an empty set, flagged by `source`, so the caller can rebuild by
 * adopting; an unreadable one (a lock) is reported and must not be written over.
 *
 * @returns {{success: true, records: object, source: string, writable: boolean}}
 */
function readInstalls(modelsRoot) {
  try {
    const { value, source } = readJsonWithBackup(installsPath(modelsRoot));
    const records = value && typeof value.records === 'object' && value.records && !Array.isArray(value.records)
      ? value.records : {};
    return { success: true, records, source, writable: source !== 'unreadable' };
  } catch (e) {
    return { success: false, records: {}, source: 'unreadable', writable: false, error: errText(e) };
  }
}

function saveRecords(modelsRoot, records) {
  try {
    fs.mkdirSync(modelsRoot, { recursive: true });
    writeJsonAtomic(installsPath(modelsRoot), { schema: SCHEMA, records });
    return { success: true };
  } catch (e) {
    return { success: false, error: errText(e) };
  }
}

/** @returns {{success: boolean, record: object|null, error?: string}} */
function getRecord(modelsRoot, modelId, variant) {
  const r = readInstalls(modelsRoot);
  if (!r.success) return { success: false, record: null, error: r.error };
  return { success: true, record: r.records[recordKey(modelId, variant)] || null };
}

/** Write (replace) one record. Refuses when the file cannot be read, so a lock never loses records. */
function writeRecord(modelsRoot, modelId, variant, record) {
  const r = readInstalls(modelsRoot);
  if (!r.writable) return { success: false, error: r.error || 'installed.json cannot be read right now' };
  return saveRecords(modelsRoot, { ...r.records, [recordKey(modelId, variant)]: record });
}

/** Remove one record. The model's files are not touched here. */
function removeRecord(modelsRoot, modelId, variant) {
  const r = readInstalls(modelsRoot);
  if (!r.writable) return { success: false, error: r.error || 'installed.json cannot be read right now' };
  const key = recordKey(modelId, variant);
  if (!r.records[key]) return { success: true, removed: false };
  const { [key]: _gone, ...rest } = r.records;
  const saved = saveRecords(modelsRoot, rest);
  return saved.success ? { success: true, removed: true } : saved;
}

/** Set `lastUsedAt` after a successful load. A missing record is not an error and is not created. */
function touchLastUsed(modelsRoot, modelId, variant, now = () => new Date().toISOString()) {
  const r = readInstalls(modelsRoot);
  if (!r.writable) return { success: false, error: r.error || 'installed.json cannot be read right now' };
  const key = recordKey(modelId, variant);
  if (!r.records[key]) return { success: true, touched: false };
  const saved = saveRecords(modelsRoot, { ...r.records, [key]: { ...r.records[key], lastUsedAt: now() } });
  return saved.success ? { success: true, touched: true } : saved;
}

/** A stored name must stay inside the models root. */
function insideRoot(modelsRoot, store) {
  if (typeof store !== 'string' || !store || path.isAbsolute(store)) return null;
  const full = path.resolve(modelsRoot, store);
  const rel = path.relative(path.resolve(modelsRoot), full);
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? full : null;
}

/**
 * The launch check: every file of the record exists and has the recorded size.
 * Filesystem stat only. No hashing, no network.
 *
 * @returns {{ok: boolean, code?: 'not-installed'|'damaged', missing: string[], wrongSize: string[]}}
 */
function launchCheck(record, modelsRoot) {
  if (!record || !Array.isArray(record.files) || !record.files.length) {
    return { ok: false, code: 'not-installed', missing: [], wrongSize: [] };
  }
  const missing = [];
  const wrongSize = [];
  for (const f of record.files) {
    const full = insideRoot(modelsRoot, f && f.store);
    if (!full) { missing.push(String(f && f.store)); continue; }
    let size;
    try { size = fs.statSync(full).size; } catch { missing.push(f.store); continue; }
    // A recorded size is exact; with none recorded, present and not empty is enough.
    if (typeof f.bytes === 'number' ? size !== f.bytes : size === 0) wrongSize.push(f.store);
  }
  const ok = !missing.length && !wrongSize.length;
  return ok ? { ok, missing, wrongSize } : { ok, code: 'damaged', missing, wrongSize };
}

/**
 * First launch of the install-record version: write an `adopted` record for every
 * legacy-named variant (v2 GPU files) whose files already pass today's size check.
 *
 * Adopts, never moves or rewrites a model file, and never fetches. An existing
 * record is left alone. A variant that fails the size check is skipped, not
 * deleted, and not recorded: the normal self-heal download handles it.
 *
 * @param {string} modelsRoot
 * @param {{list: () => object[], filesFor: Function}} registry
 * @returns {{success: boolean, adopted: string[], skipped: Array<{key: string, reason: string}>, error?: string}}
 */
function adoptLegacy(modelsRoot, registry, now = () => new Date().toISOString()) {
  const adopted = [];
  const skipped = [];
  const current = readInstalls(modelsRoot);
  if (!current.writable) return { success: false, adopted, skipped, error: current.error || 'installed.json cannot be read right now' };

  const records = { ...current.records };
  for (const row of registry.list()) {
    if (!row.legacyNames || row.bundled) continue;
    for (const variant of Object.keys(row.variants)) {
      const key = recordKey(row.id, variant);
      if (records[key]) continue;
      const files = registry.filesFor(row.id, variant) || [];
      const bad = files.find((f) => {
        const full = insideRoot(modelsRoot, f.store);
        if (!full) return true;
        try {
          const size = fs.statSync(full).size;
          return typeof f.bytes === 'number' ? size !== f.bytes : size === 0;
        } catch { return true; }
      });
      if (!files.length || bad) {
        skipped.push({ key, reason: bad ? `${bad.store} is missing or the wrong size` : 'no files' });
        continue;
      }
      records[key] = {
        version: row.version,
        files: files.map((f) => ({ store: f.store, bytes: f.bytes, sha256: f.sha256 })),
        installedAt: now(),
        source: 'adopted',
        verifiedAt: null,
        adopted: true,
        lastUsedAt: null,
      };
      adopted.push(key);
    }
  }

  if (!adopted.length) return { success: true, adopted, skipped };
  const saved = saveRecords(modelsRoot, records);
  return saved.success ? { success: true, adopted, skipped } : { success: false, adopted: [], skipped, error: saved.error };
}

module.exports = {
  FILE_NAME, SCHEMA, installsPath, recordKey,
  readInstalls, getRecord, writeRecord, removeRecord, touchLastUsed, launchCheck, adoptLegacy, insideRoot,
};
