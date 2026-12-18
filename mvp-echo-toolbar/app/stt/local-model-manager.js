/**
 * LocalModelManager — Locates the sherpa-onnx binary and the CPU model files.
 *
 * Paths come from the model registry row:
 *   - a bundled row (the Fast 110m model) lives in the installer's resources,
 *     never downloaded;
 *   - every other row lives in `<models root>/cpu/<storeKey>/`, put there by the
 *     installer.
 * With no registry (a build that does not ship one) it behaves as it always did:
 * the bundled model is the only model.
 */

const path = require('path');
const fs = require('fs');
const { log } = require('../main/logger');
const {
  resolveRegistry, rowFor, rowsForEngine, selectability, primaryVariant, rowFiles,
} = require('./registry-handle');

/** Registry-less fallback only: the bundled model, as before the registry existed. */
const MODEL_ID = 'local-fast';
const MODEL_LABEL = 'English CPU';
const MODEL_DIR_NAME = 'sherpa-onnx-nemo-parakeet-tdt_ctc-110m-en-int8';
const LEGACY_FILES = [
  { arg: '--nemo-ctc-model', name: 'model.int8.onnx' },
  { arg: '--tokens', name: 'tokens.txt' },
];
const BINARY_NAME = process.platform === 'win32' ? 'MVP-Echo CPU Engine (sherpa-onnx).exe' : 'sherpa-onnx-offline';

/**
 * Files of a row that a loader names with a flag, resolved under `dir`.
 * Bundled rows without per-file flags fall back to the legacy file names.
 * @returns {Array<{arg: string, path: string}>}
 */
function filesInDir(row, dir) {
  if (!dir) return [];
  const flagged = row ? rowFiles(row).filter((f) => f && f.arg) : [];
  const list = flagged.length ? flagged : LEGACY_FILES;
  return list.map((f) => ({ arg: f.arg, path: path.join(dir, f.name) }));
}

class LocalModelManager {
  /**
   * @param {object} [opts]
   * @param {object|null} [opts.registry]   injected registry; null = none; omitted = the shipped one
   * @param {string}      [opts.modelsRoot] models directory; omitted = the app's models directory
   */
  constructor({ registry, modelsRoot } = {}) {
    this._registryOpt = registry;
    this._modelsRootOpt = modelsRoot;
    this._binaryPath = null;
    this._modelPath = null;
    this._resolve();
  }

  get registry() {
    return resolveRegistry(this._registryOpt);
  }

  /**
   * Search for the binary and the bundled model in known locations.
   * Priority: extraResources (production) → project tree (development).
   */
  _resolve() {
    const resourcesPath = process.resourcesPath || '';

    // Binary candidates
    const binCandidates = [
      path.join(resourcesPath, 'sherpa-onnx-bin', BINARY_NAME),
      path.join(__dirname, '../../sherpa-onnx-bin', BINARY_NAME),
    ];
    for (const p of binCandidates) {
      if (fs.existsSync(p)) {
        this._binaryPath = p;
        break;
      }
    }

    // Model candidates — look for model.int8.onnx + tokens.txt
    const modelCandidates = [
      path.join(resourcesPath, 'sherpa_onnx_models', MODEL_DIR_NAME),
      path.join(__dirname, '../../sherpa_onnx_models', MODEL_DIR_NAME),
    ];
    for (const p of modelCandidates) {
      if (LEGACY_FILES.every((f) => fs.existsSync(path.join(p, f.name)))) {
        this._modelPath = p;
        break;
      }
    }

    if (this._binaryPath) log('LocalModelManager: binary at', this._binaryPath);
    else log('LocalModelManager: binary not found');

    if (this._modelPath) log('LocalModelManager: model at', this._modelPath);
    else log('LocalModelManager: model not found');
  }

  /** The models directory (where downloaded CPU models live under `cpu/`). */
  _modelsRoot() {
    if (this._modelsRootOpt) return this._modelsRootOpt;
    try {
      const { app } = require('electron');
      return require('../main/model-store').modelDir({ fallbackDir: app.getPath('userData') });
    } catch (_e) {
      return null;
    }
  }

  /** @returns {string|null} Absolute path to sherpa-onnx-offline binary. */
  getBinaryPath() {
    return this._binaryPath;
  }

  /** The id of the bundled model: the registry's bundled local row, else the legacy constant. */
  getBundledModelId() {
    const row = rowsForEngine(this.registry, 'local').find((r) => r.bundled);
    return row ? row.id : MODEL_ID;
  }

  /** Absolute paths of a downloaded row's files, or null when the models root is unknown. */
  _storedPaths(row, files) {
    const root = this._modelsRoot();
    const registry = this.registry;
    if (!root || !registry || typeof registry.storePath !== 'function') return null;
    const variant = primaryVariant(row);
    const paths = files.map((f) => {
      const rel = registry.storePath(row.id, variant, f.name);
      return rel ? path.join(root, rel) : null;
    });
    return paths.every(Boolean) ? paths : null;
  }

  /**
   * Directory holding the model's files.
   * @returns {string|null} null for an unknown model, or one that has no location yet.
   */
  getModelPath(modelId) {
    const row = rowFor(this.registry, modelId);
    if (!row) {
      if (this.registry && modelId) return null; // registry present: unknown id
      if (modelId && modelId !== MODEL_ID) return null;
      return this._modelPath;
    }
    if (row.engine !== 'local') return null;
    if (row.bundled) return this._modelPath;
    const files = rowFiles(row);
    const paths = files.length ? this._storedPaths(row, files) : null;
    if (!paths) return null;
    // A first file in a repo subfolder (onnx/x.onnx) lives at <row folder>/onnx/x.onnx: the row folder is above it.
    const sub = path.posix.dirname(String(files[0].name).replace(/\\/g, '/'));
    const up = sub === '.' ? [] : sub.split('/').map(() => '..');
    return path.resolve(path.dirname(paths[0]), ...up);
  }

  /**
   * The folder sherpa must run in: the one holding the graph whose external
   * data (`sidecarOf`) ORT resolves against the working directory. For a flat
   * row that is the model folder; null when the model has no location.
   */
  getRunDir(modelId) {
    const row = rowFor(this.registry, modelId);
    const dir = this.getModelPath(modelId);
    if (!row || !dir || row.bundled) return dir;
    const files = rowFiles(row);
    const side = files.find((f) => f && f.sidecarOf);
    const parent = side && files.find((f) => f && f.name === side.sidecarOf);
    const paths = parent ? this._storedPaths(row, [parent]) : null;
    return paths ? path.dirname(paths[0]) : dir;
  }

  /**
   * The files a loader names with a flag: `[{arg, path}]`. Empty when the model
   * has no location. Existence is NOT checked here (see isModelDownloaded).
   */
  getModelFiles(modelId) {
    const row = rowFor(this.registry, modelId);
    const dir = this.getModelPath(modelId);
    return filesInDir(row, dir);
  }

  /** @returns {boolean} Whether every file of the model is on disk at its recorded size. */
  isModelDownloaded(modelId) {
    const row = rowFor(this.registry, modelId);
    if (!row) {
      if (this.registry && modelId) return false;
      if (modelId && modelId !== MODEL_ID) return false;
      return !!this._modelPath;
    }
    if (row.engine !== 'local') return false;
    if (row.bundled) return !!this._modelPath;
    const files = rowFiles(row);
    if (!files.length) return false;
    const paths = this._storedPaths(row, files);
    if (!paths) return false;
    return files.every((f, i) => {
      try {
        const size = fs.statSync(paths[i]).size;
        // `bytes: null` means "not recorded yet": existence is all we can check.
        return typeof f.bytes === 'number' ? size === f.bytes : size > 0;
      } catch (_e) {
        return false;
      }
    });
  }

  /** @returns {Array} One entry per local row, or the bundled model when there is no registry. */
  listModels() {
    const rows = rowsForEngine(this.registry, 'local');
    if (!rows.length) {
      return [{
        id: MODEL_ID,
        label: MODEL_LABEL,
        group: 'local',
        downloaded: !!this._modelPath,
      }];
    }
    return rows.map((row) => {
      const sel = selectability(row);
      return {
        id: row.id,
        label: row.label,
        group: 'local',
        publisher: row.publisher,
        languages: row.languages,
        status: row.status,
        statusReason: row.statusReason || null,
        selectable: sel.ok,
        downloaded: sel.ok && this.isModelDownloaded(row.id),
      };
    });
  }
}

module.exports = { LocalModelManager, MODEL_ID, filesInDir };
