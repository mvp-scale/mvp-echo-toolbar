/**
 * LocalSidecarAdapter -- Runs sherpa-onnx-offline.exe as a subprocess.
 * Implements the Engine Port contract.
 *
 * What to run comes from the model registry row (loader name, files, thread
 * count); how to run it lives in `./loaders/`. Loaders never throw: they return
 * `{success:false, error, code}`, and this adapter turns that into the Error the
 * port documents, carrying the `code`.
 */

const { app } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { LocalModelManager, MODEL_ID, filesInDir } = require('../local-model-manager');
const { log } = require('../../main/logger');
const { writeJsonAtomic } = require('../atomic-json');
const { loadConfigJson } = require('../config-store');
const { getLoader } = require('./loaders');
const { SIDECAR_TIMEOUT_MS, resolveThreads } = require('./loaders/sherpa-process');
const { encodeWav16 } = require('../wav-encode');
const { resolveRegistry, rowFor, selectability } = require('../registry-handle');

/** How long one load proof may take (a first read of a 0.8 GB model from a cold disk is slow). */
const PROBE_TIMEOUT_MS = 60000;
const PROBE_SECONDS = 1;
const PROBE_RATE = 16000;

/** An Error that carries the structured `code` of a failure. */
function codedError(message, code) {
  return Object.assign(new Error(message), code ? { code } : {});
}

class LocalSidecarAdapter {
  /**
   * @param {object} [opts]
   * @param {object|null} [opts.registry]  injected registry; null = none; omitted = the shipped one
   * @param {object} [opts.modelManager]   injected model manager (tests)
   * @param {Function} [opts.spawnImpl]    replaces child_process.spawn for sherpa (tests)
   */
  constructor({ registry, modelManager, spawnImpl } = {}) {
    this._registryOpt = registry;
    this._spawnImpl = spawnImpl;
    this.modelManager = modelManager || new LocalModelManager({ registry });
    this.activeModelId = null;
    this.timeoutMs = SIDECAR_TIMEOUT_MS;
    this.configPath = path.join(app.getPath('userData'), 'local-sidecar-config.json');
    this._unread = false;
    this.threadsOverride = undefined; // `numThreads` in local-sidecar-config.json
    this._loadConfig();
  }

  get registry() {
    return resolveRegistry(this._registryOpt);
  }

  _loadConfig() {
    try {
      const { value, source } = loadConfigJson(this.configPath, 'LocalSidecarAdapter config');
      this._unread = source === 'unreadable';
      if (value) {
        this.activeModelId = value.activeModelId || null;
        if (value.numThreads !== undefined) this.threadsOverride = value.numThreads;
      }
    } catch (err) {
      log('LocalSidecarAdapter: failed to load config:', err.message);
    }
  }

  _saveConfig() {
    try {
      writeJsonAtomic(this.configPath, { activeModelId: this.activeModelId, ...(this.threadsOverride !== undefined ? { numThreads: this.threadsOverride } : {}) });
    } catch (err) {
      log('LocalSidecarAdapter: failed to save config:', err.message);
    }
  }

  /** The bundled model's id: from the registry row when there is one. */
  _bundledModelId() {
    return typeof this.modelManager.getBundledModelId === 'function'
      ? this.modelManager.getBundledModelId()
      : MODEL_ID;
  }

  /**
   * Adopt the pre-baked model when the user has never chosen one.
   *
   * `activeModelId` starts null and only switchModel()/configure() set it, so
   * on a fresh profile this adapter reported itself unavailable while its own
   * model sat on disk inside the bundle. That removed the bottom rung of the
   * fallback ladder: EngineManager falls through webgpu -> remote -> local ->
   * remote-as-fallback, so a machine with no usable GPU skipped the ready CPU
   * engine and landed on an unconfigured remote adapter.
   *
   * Deliberately never overwrites an existing choice, and requires the files
   * to actually be present — this can only turn a false negative into a true
   * positive, never make a working configuration worse.
   */
  _ensureActiveModel() {
    if (this._unread) this._loadConfig();
    if (this.activeModelId) return;
    const bundled = this._bundledModelId();
    if (!this.modelManager.isModelDownloaded(bundled)) return;
    this.activeModelId = bundled;
    // A default must not replace a choice that could not be read.
    if (!this._unread) this._saveConfig();
    log('LocalSidecarAdapter: adopted pre-baked model', bundled);
  }

  /**
   * Which loader runs `modelId`, and for which row.
   * With no registry at all (a build that does not ship one) the bundled model
   * runs through the CTC loader, as it always did.
   *
   * @returns {{row: object|null, loader: object} | {failure: {code: string, error: string}}}
   */
  _target(modelId) {
    const registry = this.registry;
    const row = rowFor(registry, modelId);
    if (!row) {
      if (registry) {
        return { failure: { code: 'model-unavailable', error: 'unavailable: this model is not in the registry' } };
      }
      return { row: null, loader: getLoader('sherpa-nemo-ctc') };
    }
    const sel = selectability(row);
    if (!sel.ok) return { failure: { code: sel.code, error: `unavailable: ${sel.reason}` } };
    const loader = getLoader(row.loader);
    if (!loader) {
      return { failure: { code: 'loader-unavailable', error: 'unavailable: this version has no runtime for this model' } };
    }
    return { row, loader };
  }

  /** The files a loader needs, as `[{arg, path}]`. Asks the manager; falls back to the row for a bare stub manager. */
  _filesFor(modelId, row) {
    if (typeof this.modelManager.getModelFiles === 'function') return this.modelManager.getModelFiles(modelId);
    return filesInDir(row, this.modelManager.getModelPath(modelId));
  }

  /** Working directory for sherpa: the folder of the model's graph files (see runSherpa). */
  _runDir(modelId) {
    const m = this.modelManager;
    const dir = typeof m.getRunDir === 'function' ? m.getRunDir(modelId) : m.getModelPath(modelId);
    return dir || undefined;
  }

  _threadsFor(row) {
    const n = row && row.loaderOptions && row.loaderOptions.numThreads;
    const sherpa = !!(row && typeof row.loader === 'string' && row.loader.startsWith('sherpa'));
    return resolveThreads({ override: this.threadsOverride, rowValue: n, sherpa });
  }

  // ── Engine Port: transcribe ──

  /**
   * @param {string} audioFilePath
   * @param {{model?: string}} [options]  `model` is the id the capture plan froze
   *   at record start. It, not whatever is active now, decides what runs: with
   *   several CPU models, reading `activeModelId` here transcribed a recording
   *   with a model the user picked after pressing record (RC-1).
   */
  async transcribe(audioFilePath, options = {}) {
    this._ensureActiveModel();
    const modelId = options.model || this.activeModelId;
    if (!modelId) throw new Error('No local model selected or downloaded');

    const target = this._target(modelId);
    if (target.failure) throw codedError(target.failure.error, target.failure.code);
    const { row, loader } = target;

    // A stub answers before anything is checked, so its reason is never masked.
    if (!loader.runtime) {
      const stubbed = await loader.transcribe(audioFilePath, { row });
      throw codedError(stubbed.error, stubbed.code);
    }

    const binaryPath = this.modelManager.getBinaryPath();
    if (!binaryPath) throw new Error('sherpa-onnx binary not found');
    if (!this.modelManager.isModelDownloaded(modelId)) {
      throw codedError(
        options.model ? `Model ${modelId} is not downloaded` : 'No local model selected or downloaded',
        'not-installed',
      );
    }

    const result = await loader.transcribe(audioFilePath, {
      row,
      binaryPath,
      files: this._filesFor(modelId, row),
      timeoutMs: this.timeoutMs,
      numThreads: this._threadsFor(row),
      // The model folder: ORT resolves a graph's `.data` file against it (R1).
      cwd: this._runDir(modelId),
      spawnImpl: this._spawnImpl,
    });
    if (!result.success) throw codedError(result.error, result.code);

    return {
      text: result.text,
      language: 'en',
      duration: 0,
      processingTime: result.processingTime,
      engine: `local-cpu (${modelId})`,
      model: modelId,
    };
  }

  // ── load proof ──

  /**
   * Does this model really load and run? Runs the row's loader once on one
   * second of generated silence (so no recording and no dictated text is
   * involved) and requires a clean exit and a readable result line. The
   * result text is never read or logged. Never throws.
   *
   * @param {string} modelId
   * @param {{timeoutMs?: number}} [opts]
   * @returns {Promise<{success: true, processingTime: number}
   *   | {success: false, code: string, error: string}>}
   */
  async probe(modelId, { timeoutMs = PROBE_TIMEOUT_MS } = {}) {
    const fail = (code, error) => ({ success: false, code, error });
    let wavPath = null;
    try {
      const target = this._target(modelId);
      if (target.failure) return fail(target.failure.code, target.failure.error);
      const { row, loader } = target;
      if (!loader.runtime) {
        const stubbed = await loader.transcribe('', { row });
        return fail(stubbed.code || 'loader-unavailable', stubbed.error);
      }
      const binaryPath = this.modelManager.getBinaryPath();
      if (!binaryPath) return fail('run-failed', 'sherpa-onnx binary not found');
      if (!this.modelManager.isModelDownloaded(modelId)) {
        return fail('not-installed', `Model ${modelId} is not downloaded`);
      }
      wavPath = path.join(os.tmpdir(), `mvp-echo-probe-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.wav`);
      fs.writeFileSync(wavPath, encodeWav16(new Float32Array(PROBE_RATE * PROBE_SECONDS), PROBE_RATE));
      const result = await loader.transcribe(wavPath, {
        row,
        loadProof: true, // a loader's speech gate must not skip the model on the proof's silence
        binaryPath,
        files: this._filesFor(modelId, row),
        timeoutMs,
        numThreads: this._threadsFor(row),
        cwd: this._runDir(modelId),
        spawnImpl: this._spawnImpl,
      });
      if (!result.success) {
        log(`LocalSidecarAdapter: load proof for ${modelId} failed: ${result.code || 'run-failed'}`);
        return fail(result.code || 'run-failed', result.error);
      }
      log(`LocalSidecarAdapter: load proof for ${modelId} passed in ${result.processingTime}ms`);
      return { success: true, processingTime: result.processingTime };
    } catch (err) {
      return fail('run-failed', `load proof error: ${err.message}`);
    } finally {
      if (wavPath) { try { fs.unlinkSync(wavPath); } catch (_e) { /* already gone */ } }
    }
  }

  // ── Engine Port: isAvailable ──

  async isAvailable() {
    const hasBinary = !!this.modelManager.getBinaryPath();
    if (!hasBinary) {
      return { available: false, error: 'sherpa-onnx binary not found' };
    }
    this._ensureActiveModel();
    const modelId = this.activeModelId;
    if (!modelId || !this.modelManager.isModelDownloaded(modelId)) {
      return { available: false, error: 'No local model downloaded' };
    }
    const target = this._target(modelId);
    if (target.failure) return { available: false, error: target.failure.error };
    const ok = await target.loader.isAvailable({
      row: target.row,
      binaryPath: this.modelManager.getBinaryPath(),
      files: this._filesFor(modelId, target.row),
    });
    return ok ? { available: true } : { available: false, error: 'No local model downloaded' };
  }

  // ── Engine Port: getHealth ──

  async getHealth() {
    const binaryPath = this.modelManager.getBinaryPath();
    const models = this.modelManager.listModels();
    const downloadedModels = models.filter(m => m.downloaded);

    let state = binaryPath && downloadedModels.length > 0 ? 'loaded' : 'unavailable';
    let loaderHealth = null;
    const modelId = this.activeModelId;
    if (modelId) {
      const target = this._target(modelId);
      if (target.failure) {
        state = 'unavailable';
        loaderHealth = { gpu: null, model: modelId, status: 'unavailable', reason: target.failure.error };
      } else {
        loaderHealth = await target.loader.getHealth({
          row: target.row, binaryPath, files: this._filesFor(modelId, target.row),
        });
        if (loaderHealth.status === 'unavailable') state = 'unavailable';
      }
    }
    return {
      adapter: 'local-sidecar',
      state,
      model: this.activeModelId,
      extra: {
        binaryFound: !!binaryPath,
        downloadedModels: downloadedModels.map(m => m.id),
        loader: loaderHealth,
        // Set by the engine manager: whether the resident host serves this model, and why not.
        persistentHost: typeof this.persistentState === 'function' && modelId ? this.persistentState(modelId) : null,
      },
    };
  }

  // ── Engine Port: switchModel ──

  async switchModel(modelId) {
    const row = rowFor(this.registry, modelId);
    const sel = selectability(row);
    if (!sel.ok) throw codedError(sel.reason, sel.code);
    if (!this.modelManager.isModelDownloaded(modelId)) {
      throw codedError(`Model ${modelId} is not downloaded`, 'not-installed');
    }
    this.activeModelId = modelId;
    this._saveConfig();
  }

  // ── Engine Port: listModels ──

  async listModels() {
    return this.modelManager.listModels().map(m => ({
      id: m.id,
      label: m.label,
      detail: m.detail,
      group: 'local',
      publisher: m.publisher,
      languages: m.languages,
      status: m.status,
      statusReason: m.statusReason,
      state: m.selectable === false
        ? 'unavailable'
        : m.downloaded
          ? (m.id === this.activeModelId ? 'loaded' : 'available')
          : 'download',
    }));
  }

  // ── Engine Port: getConfig ──

  getConfig() {
    return {
      activeModelId: this.activeModelId,
      isConfigured: !!this.activeModelId,
    };
  }

  // ── Engine Port: configure ──

  configure(config) {
    if (config.activeModelId) {
      this.activeModelId = config.activeModelId;
      this._saveConfig();
    }
  }
}

module.exports = LocalSidecarAdapter;
