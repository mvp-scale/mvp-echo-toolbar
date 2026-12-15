/**
 * LocalSidecarAdapter -- Runs sherpa-onnx-offline.exe as a subprocess.
 * Implements the Engine Port contract.
 */

const { app } = require('electron');
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');
const { LocalModelManager, MODEL_ID } = require('../local-model-manager');
const { log } = require('../../main/logger');
const { trackChild } = require('../../main/child-registry');
const { writeJsonAtomic } = require('../atomic-json');
const { loadConfigJson } = require('../config-store');

const SIDECAR_TIMEOUT_MS = 120000;

/**
 * What is safe to log from a failed run. The sidecar writes its result, which is
 * the dictated text, to the same stream as its errors, so result lines are
 * dropped (EN-10).
 */
function diagnosticTail(stderr) {
  return stderr.split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('{') && !line.includes('"text"'))
    .join('\n')
    .slice(-500);
}

/** Why a run that did not exit 0 ended. */
function describeExit(code, signal, elapsedMs, timeoutMs) {
  if (code === null) {
    return elapsedMs >= timeoutMs - 50
      ? `timed out after ${Math.round(timeoutMs / 1000)}s`
      : `was stopped (${signal})`;
  }
  // NTSTATUS error range: a crash, a missing DLL or a blocked executable.
  if (code >= 0xC0000000) return `crashed or could not start (Windows status 0x${code.toString(16)})`;
  return `exited with code ${code}`;
}

class LocalSidecarAdapter {
  constructor() {
    this.modelManager = new LocalModelManager();
    this.activeModelId = null;
    this.timeoutMs = SIDECAR_TIMEOUT_MS;
    this.configPath = path.join(app.getPath('userData'), 'local-sidecar-config.json');
    this._unread = false;
    this._loadConfig();
  }

  _loadConfig() {
    try {
      const { value, source } = loadConfigJson(this.configPath, 'LocalSidecarAdapter config');
      this._unread = source === 'unreadable';
      if (value) this.activeModelId = value.activeModelId || null;
    } catch (err) {
      log('LocalSidecarAdapter: failed to load config:', err.message);
    }
  }

  _saveConfig() {
    try {
      writeJsonAtomic(this.configPath, { activeModelId: this.activeModelId });
    } catch (err) {
      log('LocalSidecarAdapter: failed to save config:', err.message);
    }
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
    if (!this.modelManager.isModelDownloaded(MODEL_ID)) return;
    this.activeModelId = MODEL_ID;
    // A default must not replace a choice that could not be read.
    if (!this._unread) this._saveConfig();
    log('LocalSidecarAdapter: adopted pre-baked model', MODEL_ID);
  }

  // ── Engine Port: transcribe ──

  async transcribe(audioFilePath, _options = {}) {
    const binaryPath = this.modelManager.getBinaryPath();
    if (!binaryPath) {
      throw new Error('sherpa-onnx binary not found');
    }
    this._ensureActiveModel();
    if (!this.activeModelId || !this.modelManager.isModelDownloaded(this.activeModelId)) {
      throw new Error('No local model selected or downloaded');
    }

    const modelDir = this.modelManager.getModelPath(this.activeModelId);
    const modelFile = path.join(modelDir, 'model.int8.onnx');
    const tokensFile = path.join(modelDir, 'tokens.txt');
    const startTime = Date.now();

    return new Promise((resolve, reject) => {
      const args = [
        '--nemo-ctc-model=' + modelFile,
        '--tokens=' + tokensFile,
        '--num-threads=4',
        audioFilePath,
      ];

      log(`LocalSidecarAdapter: spawning ${binaryPath} ${args.join(' ')}`);

      const binDir = path.dirname(binaryPath);
      const env = { ...process.env };
      env.PATH = binDir + path.delimiter + (env.PATH || '');

      const timeoutMs = this.timeoutMs;
      const child = trackChild(spawn(binaryPath, args, {
        env,
        cwd: binDir,
        windowsHide: true,
      }));
      // Not spawn's `timeout`: Node clears that one only on 'exit', which a
      // failed spawn never emits, so it held the process open for the full term.
      const killTimer = setTimeout(() => child.kill(), timeoutMs);
      child.once('exit', () => clearTimeout(killTimer));

      let stdout = '';
      let stderr = '';
      // Decode across chunk boundaries, or a split multi-byte character is mangled.
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (chunk) => { stdout += chunk; });
      child.stderr.on('data', (chunk) => { stderr += chunk; });

      child.on('error', (err) => {
        if (!child.pid) clearTimeout(killTimer);
        reject(new Error(`sherpa-onnx spawn error: ${err.message}`));
      });

      child.on('close', (code, signal) => {
        const processingTime = Date.now() - startTime;
        // Sizes only: either stream can carry the dictated text.
        log(`LocalSidecarAdapter: sherpa-onnx exited code=${code}, time=${processingTime}ms, ` +
            `stdout=${stdout.length} chars, stderr=${stderr.length} chars`);

        if (code !== 0) {
          reject(new Error(
            `sherpa-onnx ${describeExit(code, signal, processingTime, timeoutMs)}: ${diagnosticTail(stderr)}`
          ));
          return;
        }

        // sherpa-onnx may write results to stdout or stderr depending
        // on platform/build.  Parse whichever has content.
        const text = this._parseOutput(stdout, stderr);
        if (text === null) {
          // Not "no speech": we could not read the answer at all (EN-13).
          reject(new Error('sherpa-onnx finished but its output was unreadable (no result line)'));
          return;
        }
        log(`LocalSidecarAdapter: parsed ${text.length} chars`);
        resolve({
          text,
          language: 'en',
          duration: 0,
          processingTime,
          engine: `local-cpu (${this.activeModelId})`,
          model: this.activeModelId,
        });
      });
    });
  }

  /**
   * Parse sherpa-onnx-offline output.
   *
   * All output goes to stderr. The result is a JSON line like:
   *   {"lang":"","emotion":"","event":"","text":"Hello world","timestamps":[],...}
   *
   * Extract the "text" field from that JSON.
   *
   * @returns {string|null} null when there is no result line at all.
   */
  _parseOutput(stdout, stderr) {
    const raw = (stdout + '\n' + stderr).trim();

    // Find the JSON result line and extract the text field
    for (const line of raw.split('\n')) {
      const l = line.trim();
      if (!l.startsWith('{')) continue;
      try {
        const parsed = JSON.parse(l);
        if (typeof parsed.text === 'string') {
          return parsed.text;
        }
      } catch (_e) {
        // Not valid JSON, skip
      }
    }

    return null;
  }

  // ── Engine Port: isAvailable ──

  async isAvailable() {
    const hasBinary = !!this.modelManager.getBinaryPath();
    if (!hasBinary) {
      return { available: false, error: 'sherpa-onnx binary not found' };
    }
    this._ensureActiveModel();
    const hasActiveModel = this.activeModelId && this.modelManager.isModelDownloaded(this.activeModelId);
    if (!hasActiveModel) {
      return { available: false, error: 'No local model downloaded' };
    }
    return { available: true };
  }

  // ── Engine Port: getHealth ──

  async getHealth() {
    const binaryPath = this.modelManager.getBinaryPath();
    const models = this.modelManager.listModels();
    const downloadedModels = models.filter(m => m.downloaded);
    return {
      adapter: 'local-sidecar',
      state: binaryPath && downloadedModels.length > 0 ? 'loaded' : 'unavailable',
      model: this.activeModelId,
      extra: {
        binaryFound: !!binaryPath,
        downloadedModels: downloadedModels.map(m => m.id),
      },
    };
  }

  // ── Engine Port: switchModel ──

  async switchModel(modelId) {
    if (!this.modelManager.isModelDownloaded(modelId)) {
      throw new Error(`Model ${modelId} is not downloaded`);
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
      state: m.downloaded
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
