'use strict';
/**
 * Per-machine GPU record + "probe started" sentinel (wave 4, lane P; a4.md E2 steps 4-6).
 *
 *   <userData>/gpu-gate/records.json   one record per model row on THIS machine (schema mvp-gpu-record/1)
 *   <userData>/gpu-gate/sentinel.json  written BEFORE the first GPU session, cleared when the load proof ends
 *
 * A sentinel found at start means the last GPU load never finished (crash, hang, kill): that row is recorded
 * `failed` and is NOT retried automatically (decide() refuses it) until the adapter, driver, app version or ORT
 * version changes. A load proof that FAILS cleanly also clears the sentinel, because the record then carries the
 * verdict; only a process that died leaves one behind. No transcript text is ever stored.
 */
const fs = require('fs');
const path = require('path');

const SCHEMA = 'mvp-gpu-record/1';
/** `inconclusive`: the load failed for a reason that is not evidence about the GPU (missing asset, download, cancel). Never blocks a retry. */
const RESULTS = ['ok', 'slow', 'failed', 'crashed', 'inconclusive'];

function writeAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}
function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
const rowKey = (modelId, variant) => `${modelId}${variant ? `#${variant}` : ''}`;

function createGpuRecordStore(dir, meta, { now = () => new Date().toISOString(), log = () => {} } = {}) {
  const recordsFile = path.join(dir, 'records.json');
  const sentinelFile = path.join(dir, 'sentinel.json');
  const load = () => readJson(recordsFile, { schema: SCHEMA, rows: {} });
  const save = (db) => writeAtomic(recordsFile, `${JSON.stringify(db, null, 2)}\n`);
  const base = () => ({ schema: SCHEMA, app: meta.app, electron: meta.electron, ort_web: meta.ort_web });

  return {
    recordsFile, sentinelFile,

    /** At app start, before any GPU session. Marks the row of a leftover sentinel failed; returns it or null. */
    sweepStale() {
      const s = readJson(sentinelFile, null);
      if (!fs.existsSync(sentinelFile)) return null;
      const db = load();
      const rec = {
        ...base(), ...(s && typeof s === 'object' ? { model_id: s.model_id, variant: s.variant ?? null, adapter: s.adapter ?? null, file_sha256s: s.file_sha256s ?? null } : { model_id: 'unknown', variant: null, adapter: null, file_sha256s: null }),
        features: s?.features ?? null, limits: s?.limits ?? null, load_ms: null, canary_wer: null, decode_rtf: null,
        result: 'failed', error_text: 'the previous GPU load did not finish (crash, hang or kill); not retried automatically',
        previous_run_crashed: true, timestamp: now(),
      };
      db.rows[rowKey(rec.model_id, rec.variant)] = rec;
      save(db);
      try { fs.unlinkSync(sentinelFile); } catch { /* gone */ }
      log(`GPU gate: stale sentinel found; row ${rowKey(rec.model_id, rec.variant)} marked failed on this machine`);
      return rec;
    },

    /** Write the sentinel BEFORE the first GPU session. Throws if another engine's sentinel is live (one engine at a time). */
    begin(info) {
      if (fs.existsSync(sentinelFile)) {
        const cur = readJson(sentinelFile, {});
        throw new Error(`a GPU load for ${cur.model_id || 'another model'} is already in progress or did not finish; one GPU engine at a time`);
      }
      writeAtomic(sentinelFile, JSON.stringify({ model_id: info.model_id, variant: info.variant ?? null, adapter: info.adapter ?? null, features: info.features ?? null, limits: info.limits ?? null, file_sha256s: info.file_sha256s ?? null, started: now(), pid: process.pid }));
    },

    /** The load proof ended. Writes the record and clears the sentinel. result is one of RESULTS. */
    finish(r) {
      if (!RESULTS.includes(r.result)) throw new Error(`unknown gpu record result: ${r.result}`);
      const s = readJson(sentinelFile, {});
      const rec = {
        ...base(), model_id: r.model_id ?? s.model_id, variant: r.variant ?? s.variant ?? null, file_sha256s: r.file_sha256s ?? s.file_sha256s ?? null,
        adapter: r.adapter ?? s.adapter ?? null, features: r.features ?? s.features ?? null, limits: r.limits ?? s.limits ?? null,
        load_ms: r.load_ms ?? null, canary_wer: r.canary_wer ?? null, decode_rtf: r.decode_rtf ?? null,
        differential: r.differential ?? null,
        result: r.result, error_text: r.error_text ? String(r.error_text).slice(0, 500) : null, timestamp: now(),
      };
      const db = load();
      db.rows[rowKey(rec.model_id, rec.variant)] = rec;
      save(db);
      try { fs.unlinkSync(sentinelFile); } catch { /* none */ }
      return rec;
    },

    /** Should this row be tried now? Refuses a row this machine already failed, unless something changed. */
    decide(modelId, variant, current) {
      const rec = load().rows[rowKey(modelId, variant)];
      if (!rec) return { allow: true, reason: null };
      if (rec.result !== 'failed' && rec.result !== 'crashed') return { allow: true, reason: null, record: rec };
      // A verdict is stale after ANY change of app, ONNX Runtime or Electron (a fix ships as an app update, and the
      // renderer does not always send an adapter). Adapters are compared only when both sides have one.
      const b = base();
      const adapter = current && current.adapter;
      const sameAdapter = !adapter || !rec.adapter || JSON.stringify([adapter.vendor, adapter.architecture, adapter.description]) === JSON.stringify([rec.adapter.vendor, rec.adapter.architecture, rec.adapter.description]);
      if (rec.app !== b.app || rec.ort_web !== b.ort_web || rec.electron !== b.electron || !sameAdapter) return { allow: true, reason: null, reprobe: true, record: rec };
      return { allow: false, record: rec, reason: `GPU row not retried: it ${rec.previous_run_crashed ? 'did not finish last time' : 'failed'} on this machine (${rec.error_text || 'no detail'}). It is tried again after a change of GPU, driver, app or ONNX Runtime version.` };
    },

    records: () => load(),
  };
}

/** IPC for the renderer's gate. Channels: gpu-gate:begin | finish | decide. */
function registerGpuRecordIpc(ipcMain, store, { log = () => {} } = {}) {
  ipcMain.handle('gpu-gate:begin', (_e, info) => { try { store.begin(info || {}); return { success: true }; } catch (e) { return { success: false, error: String(e.message || e) }; } });
  ipcMain.handle('gpu-gate:finish', (_e, r) => { try { const rec = store.finish(r || {}); log(`GPU gate: ${rec.model_id} -> ${rec.result}`); return { success: true, data: { result: rec.result } }; } catch (e) { return { success: false, error: String(e.message || e) }; } });
  ipcMain.handle('gpu-gate:decide', (_e, a) => { try { return { success: true, data: store.decide(a && a.model_id, a && a.variant, a) }; } catch (e) { return { success: false, error: String(e.message || e) }; } });
}

module.exports = { SCHEMA, RESULTS, createGpuRecordStore, registerGpuRecordIpc, rowKey };
