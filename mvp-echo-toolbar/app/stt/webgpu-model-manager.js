/**
 * WebGpuModelManager -- Tracks WebGPU model availability for the engine port.
 *
 * The WebGPU path loads in the renderer (parakeet.js and friends); main only
 * knows which rows exist, whether the renderer reported a model ready, and how
 * to turn a row into the spec the renderer loads from. Rows come from the model
 * registry; with none, the single built-in model is listed as before.
 */

const { log } = require('../main/logger');
const {
  resolveRegistry, rowFor, rowsForEngine, selectability, primaryVariant, rowFiles,
} = require('./registry-handle');
const { buildLoadSpec } = require('./adapters/loaders/webgpu-specs');

/** Registry-less fallback only. */
const MODEL_ID = 'webgpu-parakeet-0.6b';
const MODEL_LABEL = 'English GPU';

class WebGpuModelManager {
  /** @param {{registry?: object|null}} [opts] injected registry; null = none; omitted = the shipped one */
  constructor({ registry } = {}) {
    this._registryOpt = registry;
    // The renderer loads the model — we just track readiness.
    this._ready = false;
    this._readyId = null; // which model the renderer reported; null = not said
  }

  get registry() {
    return resolveRegistry(this._registryOpt);
  }

  /**
   * Mark the loaded model as ready (called after the renderer loads it).
   * @param {boolean} ready
   * @param {string} [modelId] which model; omitted = the report did not say
   */
  setReady(ready, modelId) {
    this._ready = ready;
    this._readyId = ready && modelId ? modelId : null;
    log(`WebGpuModelManager: ready=${ready}`);
  }

  /** @returns {boolean} Whether the model is loaded and ready for inference. */
  isModelDownloaded(modelId) {
    if (!this._ready) return false;
    return !modelId || !this._readyId || this._readyId === modelId;
  }

  /** Is `modelId` a WebGPU row this build knows? With no registry: only the built-in one. */
  isKnownModel(modelId) {
    const registry = this.registry;
    if (!registry) return modelId === MODEL_ID;
    const row = rowFor(registry, modelId);
    return !!row && row.engine === 'webgpu';
  }

  /** `{ok:true}` or `{ok:false, code, reason}` for an id the user wants to select. */
  selectable(modelId) {
    if (!this.isKnownModel(modelId)) return { ok: false, code: 'model-unavailable', reason: `Unknown WebGPU model: ${modelId}` };
    return selectability(rowFor(this.registry, modelId));
  }

  /**
   * The spec the renderer worker loads `modelId` from.
   * @param {string} modelId
   * @param {string|null} variant         null = the row's default
   * @param {(file: object) => string} urlFor  URL for one file entry
   * @returns {{ok: true, spec: object} | {ok: false, code: string, error: string}}
   */
  buildLoadSpec(modelId, variant, urlFor) {
    const registry = this.registry;
    const row = rowFor(registry, modelId);
    if (!row || row.engine !== 'webgpu') {
      return { ok: false, code: 'model-unavailable', error: 'unavailable: this model is not in the registry' };
    }
    const v = variant || primaryVariant(row);
    const files = registry && typeof registry.filesFor === 'function'
      ? (registry.filesFor(modelId, v) || [])
      : rowFiles(row, v);
    return buildLoadSpec(row, v, files, urlFor);
  }

  /** @returns {Array} One entry per WebGPU row, or the built-in model when there is no registry. */
  listModels() {
    const rows = rowsForEngine(this.registry, 'webgpu');
    if (!rows.length) {
      return [{ id: MODEL_ID, label: MODEL_LABEL, group: 'webgpu', downloaded: this._ready }];
    }
    return rows.map((row) => {
      const sel = selectability(row);
      return {
        id: row.id,
        label: row.label,
        group: 'webgpu',
        publisher: row.publisher,
        languages: row.languages,
        status: row.status,
        statusReason: row.statusReason || null,
        selectable: sel.ok,
        downloaded: sel.ok && this.isModelDownloaded(row.id) && this._ready,
      };
    });
  }
}

module.exports = { WebGpuModelManager, MODEL_ID };
