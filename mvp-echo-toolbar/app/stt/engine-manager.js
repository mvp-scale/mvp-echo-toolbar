/**
 * EngineManager -- Hexagonal coordinator for STT adapters.
 *
 * Owns the lifecycle of all adapters (remote, local-sidecar), selects the
 * active one, and exposes IPC handlers that the renderer (CaptureApp,
 * SettingsPanel) already expects.
 *
 * IPC channels registered:
 *   cloud:get-config       - returns active adapter config
 *   cloud:configure        - updates active adapter config
 *   cloud:test-connection  - availability + health check
 *   (model switching is `model:select`, main/model-selection.js; `switchModel` below is its thin wrapper)
 *   processAudio           - main transcription entry point
 */

const { ipcMain, app } = require('electron');
const path = require('path');
const os = require('os');
const fs = require('fs');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { log } = require('../main/logger');
const { writeJsonAtomic } = require('./atomic-json');
const { loadConfigJson } = require('./config-store');
const { validateEndpointUrl } = require('./endpoint-url');
const { trackChild } = require('../main/child-registry');
const {
  DEFAULT_MODEL, createState, restore, engineForModel, applyModelReady, applyDownloadProgress,
  sameVisibleState, toPersisted, applyModelFailed, applyDownloadFailed, applyProof,
  choose, reside, choicesOf, MODES,
} = require('./engine-state');
const { mark, sinceStart } = require('../main/timing');

const RemoteAdapter = require('./adapters/remote-adapter');
const LocalSidecarAdapter = require('./adapters/local-sidecar-adapter');
const { PersistentHostPool } = require('./persistent-host');
const WebGpuBridgeAdapter = require('./adapters/webgpu-bridge-adapter');
const { resolveRegistry, rowFor, selectability } = require('./registry-handle');
const { encodeWav16 } = require('./wav-encode');

/** Live chunks are always 16 kHz mono; the renderer resamples before it sends. */
const LIVE_SAMPLE_RATE = 16000;

/** The audio bytes as a Buffer. Anything that is not bytes is refused. */
function toAudioBuffer(data) {
  if (data instanceof Uint8Array) return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  if (data instanceof ArrayBuffer || Array.isArray(data)) return Buffer.from(data);
  throw new Error('No audio data received');
}

class EngineManager {
  /**
   * @param {object} [opts]
   * @param {object|null} [opts.registry]  injected model registry; null = none; omitted = the shipped one
   */
  constructor({ registry } = {}) {
    this._registryOpt = registry;

    /** @type {RemoteAdapter} */
    this.remoteAdapter = new RemoteAdapter();

    /** @type {LocalSidecarAdapter} */
    this.localSidecarAdapter = new LocalSidecarAdapter({ registry });

    /**
     * Keeps one sherpa model resident between dictations. Optional by design:
     * it declines (and the spawn-per-call path runs) whenever the server exe is
     * not installed, the loader has no audio server, or a call fails.
     */
    this.persistentHost = new PersistentHostPool();
    this.localSidecarAdapter.persistentState = (id) => this.getPersistentState(id);

    /** @type {WebGpuBridgeAdapter} */
    this.webgpuAdapter = new WebGpuBridgeAdapter({ registry });

    /**
     * Currently active adapter.  Starts as remote; initialize() may change it.
     * @type {RemoteAdapter|LocalSidecarAdapter|WebGpuBridgeAdapter}
     */
    this.activeAdapter = this.remoteAdapter;

    /** Human-readable name of the active adapter. */
    this.activeAdapterName = 'remote';

    /** Currently selected model ID (tracks across adapter switches). Restored in initialize(). */
    this.selectedModelId = 'local-fast';

    /** Reference to the main BrowserWindow (for popup notifications). */
    this.mainWindow = null;

    /** Reference to the popup BrowserWindow (for transcription updates). */
    this.popupWindow = null;

    /** Most recent transcription text (for popup recall). */
    this.lastTranscription = '';

    /** Most recent transcription metadata. */
    this.lastTranscriptionMeta = {};

    /**
     * Resolves once initialize() has finished restoring model selection.
     * IPC handlers that depend on activeAdapter / selectedModelId await this
     * so the renderer's startup config-load doesn't race past it.
     */
    this._readyPromise = new Promise((resolve) => { this._resolveReady = resolve; });

    /**
     * Monotonic switch counter. A switch captures this before its first await
     * and refuses to act on the result if a newer one has started since.
     */
    this._switchGen = 0;

    /** Phase 0 marks. A GPU switch is timed until the renderer reports ready. */
    this._readyMarked = false;
    this._pendingSwitch = null;

    /** Cleared by --no-failed-state: a failed load then reads as 'loading', as before. */
    this.failedStateEnabled = true;

    /** The main-process selection controller (model-selection.js); null in a bare manager. */
    this._selection = null;

    /** Listeners of the capture window's load reports (the controller's load proof). */
    this._gpuListeners = new Set();

    /** Lazy getters for windows; resolved at IPC-call time, not setupIPC time. */
    this._getHiddenWindow = () => null;
    this._getPopupWindow = () => null;
  }

  // ── Lifecycle ──

  /**
   * Restore the saved selection, without waiting on any network or GPU answer
   * that the restore itself does not need.
   *
   * There used to be a webgpu -> remote -> local probe ladder here. Its choice
   * was always overwritten by the restore below, and it held the ready gate open
   * on a GPU probe and a remote request whose answers nothing used. The restore
   * probes the GPU itself, only when the saved engine needs it.
   *
   * @returns {Promise<{adapter: string}>}
   */
  async initialize() {
    log('EngineManager: Initializing...');

    // Clean up orphaned temp files from previous sessions / crashes
    this._cleanupOrphanedTempFiles();

    // Not a probe: filesystem checks only. Its side effect is the point -- a
    // fresh profile adopts the bundled CPU model, which restore does not do.
    try {
      await this.localSidecarAdapter.isAvailable();
    } catch (error) {
      log('EngineManager: local sidecar check failed:', error.message);
    }

    await this._restoreModelSelection();
    return { adapter: this.activeAdapterName };
  }

  /**
   * Rebuild selection from the single record.
   *
   * Replaces a three-branch precedence puzzle over three independent config
   * files — two of whose branches could outrank an explicit user choice — with:
   * read one record, repair the engine/model pair, and describe whether it can
   * run. A restart never changes which engine you are on; if the hardware for
   * your selection has gone away, the record says so and the UI shows it.
   *
   * The GPU is probed lazily, only when something actually wants WebGPU, and
   * 'unknown' is passed through as 'indeterminate' so a cold boot (where the
   * renderer that answers the probe cannot be up yet) trusts the saved
   * preference instead of disabling WebGPU every time.
   */
  async _restoreModelSelection() {
    try {
      const saved = this._loadEngineState() || this._migrateLegacyConfigs();

      let gpu = 'indeterminate';
      if (saved && engineForModel(saved.modelId) === 'webgpu') {
        const probed = await this.webgpuAdapter.probeGpuCapability();
        gpu = probed === 'available' ? 'usable'
          : probed === 'unavailable' ? 'unusable'
            : 'indeterminate';
      }

      let state = restore(saved, { gpu });
      // A live-only model (old or hand-edited record) is never left in Recorded.
      if (!this._modesFor(state.recordedModelId).includes('recorded')) {
        state = choose(state, DEFAULT_MODEL, ['recorded']);
      }
      this._applyState(state);

      // Persist immediately. Applying in memory only meant engine-state.json
      // was never created until the user happened to switch models, so
      // migration re-ran on EVERY boot using the legacy precedence — which
      // reads the stale webgpu config first. An existing install where the user
      // had chosen CPU would be silently moved to GPU on upgrade and stay there.
      // Writing here makes migration happen exactly once, which is the whole
      // point of having one record.
      // Except when the record on disk was damaged: it is then left exactly as
      // it is until the user next chooses something.
      if (!this._keepStateFile) this._saveEngineState(state);

      if (state.reason) {
        log(`EngineManager: ${state.reason} (selected ${state.modelId})`);
      } else {
        log('EngineManager: restored model selection:', state.modelId);
      }
    } catch (error) {
      log('EngineManager: could not restore model selection:', error.message);
      // Run on the CPU floor for this session. Deliberately not persisted: the
      // saved record is the user's choice and may be readable next time.
      if (!this.state) this._applyState(createState());
    }
  }

  /**
   * Wrap initialize() so the ready promise resolves when it finishes,
   * regardless of which return path was taken.
   */
  async initializeAndSignalReady() {
    try {
      const result = await this.initialize();
      // A CPU or remote record never reaches status 'ready', so "ready" for
      // them means only that initialization finished. A GPU record is marked
      // when the renderer reports the model loaded (see _markModelReady).
      if (this.state && this.state.engine !== 'webgpu') {
        this._markReady(this.state.engine, 'init_complete');
      }
      return result;
    } finally {
      this._resolveReady();
    }
  }

  /**
   * Give up on initialization and release anything awaiting readiness.
   *
   * Called when a precondition for initialize() can never be met -- e.g. the
   * hidden renderer failed to load, so the GPU probe (which runs via
   * executeJavaScript against it) can't happen. Without this, every IPC handler
   * that awaits _readyPromise hangs forever and the popup/Settings never open.
   *
   * @param {string} reason - logged for diagnosis
   */
  abortInitialization(reason) {
    log(`EngineManager: initialization aborted - ${reason}`);
    this._resolveReady();
  }

  /**
   * Restore the persisted model selection from adapter configs.
   * Called once at the end of initialize() after adapter probing.
   *
   * Priority:
   *   1. Remote adapter's saved selectedModel (from toolbar-endpoint-config.json)
   *   2. Local sidecar adapter's saved activeModelId (from local-sidecar-config.json)
   *   3. Keep the default 'local-fast'
   */
  /** Absolute path of the single persisted record. */
  _engineStatePath() {
    return path.join(app.getPath('userData'), 'engine-state.json');
  }

  /**
   * @returns {object|null} the persisted record, or null on first run.
   *
   * Null sends the caller to the legacy configs, so only a MISSING record may
   * return it. A damaged one falls back to its backup, and failing that to the
   * CPU default: the legacy files are a guess for installs that predate the
   * record, and they favour the GPU (EN-03).
   */
  _loadEngineState() {
    this._keepStateFile = false;
    const { value, source } = loadConfigJson(this._engineStatePath(), 'EngineManager: engine-state.json');
    if (source === 'missing') return null;
    this._keepStateFile = source !== 'file';
    this._stateUnread = source === 'unreadable';
    if (value) return value;
    log('EngineManager: starting on the CPU engine until a model is selected');
    return { modelId: DEFAULT_MODEL };
  }

  _saveEngineState(state) {
    const target = this._engineStatePath();
    try {
      writeJsonAtomic(target, toPersisted(state));
      // Verify rather than assume. A write that neither throws nor produces a
      // file is not something I was willing to keep reasoning about from a
      // distance — two theories about where it went were both wrong, so the
      // app now reports the resolved path and whether the file exists
      // afterwards.
      log(`EngineManager: wrote engine-state to ${target} (exists=${fs.existsSync(target)})`);
    } catch (err) {
      log(`EngineManager: could not write engine-state.json to ${target}:`, err);
    }
  }

  /**
   * First-run only: derive a record from the three legacy config files.
   *
   * Existing installs must not lose their selection just because the storage
   * moved. This reproduces the OLD precedence deliberately — it is the best
   * available guess at intent when there is no record of what came last. From
   * the first `switchModel()` onwards the record is authoritative and this is
   * never consulted again, which is what stops a stale entry outranking an
   * explicit choice a second time.
   */
  _migrateLegacyConfigs() {
    try {
      const webgpuConfig = this.webgpuAdapter.getConfig();
      if (webgpuConfig.activeModelId && webgpuConfig.isConfigured) {
        return { modelId: webgpuConfig.activeModelId };
      }
      const remoteConfig = this.remoteAdapter.getConfig();
      if (remoteConfig.selectedModel && remoteConfig.isConfigured) {
        return { modelId: remoteConfig.selectedModel };
      }
      const localConfig = this.localSidecarAdapter.getConfig();
      if (localConfig.activeModelId) {
        return { modelId: localConfig.activeModelId };
      }
    } catch (err) {
      log('EngineManager: legacy config migration failed:', err.message);
    }
    return null;
  }

  /**
   * Install the function that pushes the record to every renderer.
   *
   * Main→popup previously had no state channel at all, which is why the popup
   * fabricated every status it displayed. One writer, broadcast on every write.
   */
  setStateBroadcaster(fn) {
    this._broadcastState = fn;
  }

  /**
   * Resolve the adapter that can actually run `modelId`.
   *
   * processAudio used to dispatch on `this.activeAdapter` and merely forward
   * `options.model` without looking at it. So when the renderer correctly fell
   * back to CPU for a recording — because the GPU worker was not warm — the
   * audio still went to the WebGPU adapter, which is main-process-only and
   * throws "transcribe() called on main-process adapter". The recording was
   * lost even though every earlier decision had been right.
   *
   * The model id is the routing table; the active adapter is only a default for
   * callers that do not name one.
   */
  _adapterForModel(modelId) {
    if (!modelId) return this.activeAdapter;
    switch (engineForModel(modelId)) {
      case 'webgpu': return this.webgpuAdapter;
      case 'local': return this.localSidecarAdapter;
      default: return this.remoteAdapter;
    }
  }

  /**
   * The CPU engine's arguments for one model, as the one-shot loader builds them.
   * @returns {{modelId, loaderName, binaryPath, args, cwd, spawnImpl, row}|null} null = not a sherpa-style row we can host
   */
  _persistentContext(audioPath, modelId) {
    const a = this.localSidecarAdapter;
    if (typeof a._target !== 'function' || typeof a._filesFor !== 'function') return null;
    if (typeof a._ensureActiveModel === 'function') a._ensureActiveModel();
    const id = modelId || a.activeModelId;
    if (!id) return null;
    const target = a._target(id);
    if (target.row && target.row.speechGate) return null; // the gate sits on the loader; the host would bypass it
    if (target.failure || !target.loader || !target.loader.runtime || typeof target.loader.buildArgs !== 'function') return null;
    const binaryPath = a.modelManager.getBinaryPath();
    if (!binaryPath || !a.modelManager.isModelDownloaded(id)) return null;
    const built = target.loader.buildArgs({
      files: a._filesFor(id, target.row), audioPath, numThreads: a._threadsFor(target.row),
    });
    if (!built || !built.ok) return null;
    return {
      modelId: id, loaderName: target.loader.name, binaryPath, args: built.args,
      cwd: a._runDir(id), spawnImpl: a._spawnImpl, row: target.row,
    };
  }

  /**
   * Try the resident host. Returns the adapter-shaped result, or null to mean
   * "run the ordinary spawn-per-call path". Never throws.
   */
  async _tryPersistentHost(audioPath, modelId) {
    try {
      const ctx = this._persistentContext(audioPath, modelId);
      if (!ctx) return null;
      const r = await this.persistentHost.transcribe(audioPath, ctx);
      if (!r.success) {
        // Loud, not silent: the row state and the result both carry the reason.
        log(`EngineManager: persistent=false model=${ctx.modelId} reason=${r.error || 'unknown'}; spawn-per-call`);
        this._lastPersistentRoute = { modelId: ctx.modelId, persistent: false, reason: r.error || 'unknown' };
        return null;
      }
      log(`EngineManager: persistent=true model=${ctx.modelId}`);
      this._lastPersistentRoute = { modelId: ctx.modelId, persistent: true, reason: null };
      return {
        text: r.text, language: 'en', duration: 0, processingTime: r.processingTime,
        engine: `local-cpu (${ctx.modelId})`, model: ctx.modelId, persistent: true,
      };
    } catch (err) {
      log('EngineManager: persistent=false (host threw):', err.message);
      this._lastPersistentRoute = { modelId, persistent: false, reason: err.message };
      return null;
    }
  }

  /** Row state for the resident CPU host: persistent, the reason it is not, and any cooldown. */
  getPersistentState(modelId) {
    try { return this.persistentHost.stateFor(modelId); } catch (_e) { return null; }
  }

  /** Start the resident CPU server for a model before its first dictation. Never throws. */
  async prewarmCpu(modelId) {
    try {
      const ctx = this._persistentContext('', modelId);
      return ctx ? await this.persistentHost.prewarm(ctx) : false;
    } catch (_e) { return false; }
  }

  /** Stop the resident CPU server (app quit). */
  async disposePersistentHost() {
    try { await this.persistentHost.dispose(); } catch (_e) { /* quitting */ }
  }

  /**
   * Does this dispatch need WebM transcoded to WAV first?
   *
   * The sidecar reads WAV only. This has to follow the SAME resolution as
   * _adapterForModel — it previously keyed off `activeAdapterName`, so once
   * dispatch started routing by model id the two disagreed: with WebGPU
   * selected and the renderer correctly falling back to CPU, the conversion was
   * skipped and sherpa-onnx got a raw .webm ("Expected chunk_id RIFF").
   */
  _needsWavConversion(modelId) {
    return this._adapterForModel(modelId) === this.localSidecarAdapter;
  }

  /**
   * Endpoint and API-key config belongs to the REMOTE adapter, always.
   *
   * cloud:configure used to call this.activeAdapter.configure(). With the CPU
   * engine active that reached LocalSidecarAdapter, whose configure() reads only
   * activeModelId and silently drops endpointUrl — so the log said
   * "Configuring adapter: http://…" while the remote adapter still had nothing,
   * and selecting a hosted model failed with "Remote endpoint not configured"
   * for reasons the log actively contradicted. Same class as processAudio
   * routing on the active adapter: route by what the operation is ABOUT, not by
   * what happens to be selected.
   */
  configureEndpoint(config) {
    if (!config || typeof config !== 'object') {
      return { success: false, error: 'No endpoint settings received' };
    }
    if (config.endpointUrl !== undefined) {
      const checked = validateEndpointUrl(config.endpointUrl);
      if (!checked.ok) {
        // The value is not logged: a key pasted into the wrong box lands here.
        log('EngineManager: endpoint settings not saved: not an http(s) address');
        return { success: false, error: checked.error };
      }
    }
    log('EngineManager: Configuring remote endpoint:', config.endpointUrl || '(no URL)');
    // Transport only. A `model` arriving here is the same conflation in the
    // other direction — SettingsPanel used to post one after every switch, so
    // picking the CPU engine wrote "local-fast" into the hosted endpoint's
    // config file. Which model is selected belongs to the record.
    const saved = this.remoteAdapter.configure({
      endpointUrl: config.endpointUrl,
      apiKey: config.apiKey,
      language: config.language,
    });
    return saved === false
      ? { success: false, error: 'Could not save the settings to disk' }
      : { success: true };
  }

  /** Probe the remote endpoint specifically — never whatever is active. */
  async testConnection() {
    return this.remoteAdapter.isAvailable();
  }

  /**
   * The endpoint form's view of the world.
   *
   * Same rule as configureEndpoint: this question is ABOUT the remote endpoint,
   * so it is answered by the remote adapter. It used to return
   * `this.activeAdapter.getConfig()`, so with the CPU engine selected — the
   * default — Settings received the local sidecar's config, which has no
   * `endpointUrl`. The field rendered empty, and the panel's save-on-change
   * effect then wrote that empty value straight back to disk. Opening Settings
   * deleted the endpoint. See test/endpoint-config.test.js.
   *
   * `isConfigured` is deliberately absent. It meant three different things
   * across the three adapters, and the local one's ("a local model is set")
   * is what lit a green "Connected" dot above an empty endpoint box. Whether an
   * endpoint works is a question only a request to it can answer.
   */
  getCloudConfig() {
    const remote = this.remoteAdapter.getConfig();
    return {
      endpointUrl: remote.endpointUrl ?? null,
      apiKey: remote.apiKey ?? null,
      language: remote.language ?? null,
      selectedModel: this.selectedModelId,
      endpoint: (this.state && this.state.endpoint) || { url: null, verifiedAt: null },
    };
  }

  /** Point activeAdapter/selectedModelId at whatever the record says. */
  _applyState(state) {
    this.state = state;
    this.selectedModelId = state.modelId;
    if (typeof this._broadcastState === 'function') {
      try { this._broadcastState(state); } catch (err) { log('EngineManager: state broadcast failed:', err.message); }
    }
    if (state.engine === 'webgpu') {
      this.activeAdapter = this.webgpuAdapter;
      this.activeAdapterName = 'webgpu';
    } else if (state.engine === 'local') {
      this.activeAdapter = this.localSidecarAdapter;
      this.activeAdapterName = 'local-sidecar';
    } else {
      this.activeAdapter = this.remoteAdapter;
      this.activeAdapterName = 'remote';
    }
  }

  _markReady(engine, meaning) {
    if (this._readyMarked) return;
    this._readyMarked = true;
    mark('t_ready', sinceStart(), { engine, meaning });
  }

  _markSwitch(pending, meaning) {
    mark('t_switch', Date.now() - pending.start, { engine: pending.engine, model: pending.modelId, meaning });
  }

  /** The renderer's readiness report, as it bears on the Phase 0 marks. */
  _markModelReady(ready) {
    if (!this.state || this.state.engine !== 'webgpu') return;
    const pending = this._pendingSwitch;
    if (!ready) {
      // This load failed. A later retry would include the wait between them,
      // which is not how long the switch took.
      this._pendingSwitch = null;
      return;
    }
    this._markReady('webgpu', 'model_ready');
    if (pending && pending.modelId === this.state.modelId) {
      this._pendingSwitch = null;
      this._markSwitch(pending, 'model_ready');
    }
  }

  /**
   * The capture renderer is gone (crashed or being recreated), and with it the
   * loaded GPU model. It cannot report that itself, so main does. Not
   * persisted, and an 'unusable' verdict and its reason are left alone.
   */
  noteRendererLost() {
    this.webgpuAdapter.modelManager.setReady(false);
    if (!this.state || this.state.engine !== 'webgpu') return;
    this._pendingSwitch = null;
    if (this.state.status !== 'ready' && this.state.status !== 'downloading') return;
    this._applyState(applyModelReady(this.state, false));
  }

  /**
   * The renderer's load of a model failed. Not persisted, and nothing on disk is
   * touched.
   */
  noteModelFailed(failure = {}) {
    this.webgpuAdapter.modelManager.setReady(false);
    if (!this.state) return;
    log(`EngineManager: model load failed (kind=${failure.kind}, phase=${failure.phase})`);
    const next = this.failedStateEnabled
      ? applyModelFailed(this.state, failure)
      : applyModelReady(this.state, false);
    // Only a visible change: the renderer re-inits on broadcasts (CW-01).
    if (!sameVisibleState(this.state, next)) this._applyState(next);
    this._markModelReady(false);
  }

  /** A download run by main ended without succeeding (EN-05). */
  noteDownloadFailed(failure) {
    if (!this.state || !this.failedStateEnabled) return;
    const next = applyDownloadFailed(this.state, failure);
    if (!sameVisibleState(this.state, next)) this._applyState(next);
  }

  /**
   * Fold observed download progress into the record and rebroadcast.
   *
   * The single writer for this fact. Both producers call it: the renderer's hub
   * download (over `webgpu:download-progress`) and the on-disk model store,
   * which already runs in this process and so calls it directly with no IPC hop.
   *
   * The guard that matters lives in applyDownloadProgress, not here: it keys on
   * the payload's modelId — what the download is ABOUT — so a tick for a model
   * the user has since moved off is dropped rather than repainting the record.
   */
  reportDownloadProgress({ modelId, loaded, total, pct } = {}) {
    if (!this.state) return;
    this._applyState(applyDownloadProgress(this.state, { modelId, loaded, total, pct }));
  }

  // ── Core operations ──

  /**
   * Transcribe audio data from the renderer.
   *
   * The renderer sends a Uint8Array, which IPC structured-clones as bytes.
   * We write it to a temp file, delegate to the active adapter, then clean up.
   *
   * @param {Uint8Array|ArrayBuffer|number[]} audioData - Audio bytes (from IPC).
   * @param {Object}   [options]
   * @param {string}   [options.model]
   * @param {string}   [options.language]
   * @returns {Promise<{success: boolean, text: string, processingTime: number, engine: string, language: string, model: string, error?: string}>}
   */
  async processAudio(audioData, options = {}) {
    const opts = this._rerouteRetry(options);
    const result = await this._processAudio(audioData, opts);
    this._noteDictation(opts.model, result);
    return result;
  }

  async _processAudio(audioData, options = {}) {
    const webmPath = path.join(
      os.tmpdir(),
      `mvp-echo-audio-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.webm`
    );

    let transcribePath = webmPath;
    let wavPath = null;

    try {
      // Write WebM audio to temp file
      const audioBuffer = toAudioBuffer(audioData);
      fs.writeFileSync(webmPath, audioBuffer);
      log(`EngineManager: Wrote WebM to ${webmPath} (${audioBuffer.byteLength} bytes)`);

      // Convert WebM→WAV when the DISPATCH TARGET is the sidecar — which is not
      // necessarily the active adapter, because the renderer may have frozen a
      // CPU capture plan while the user's selection is still WebGPU.
      if (this._needsWavConversion(options.model)) {
        wavPath = path.join(
          os.tmpdir(),
          `mvp-echo-audio-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.wav`
        );
        log('EngineManager: Converting WebM→WAV via ffmpeg...');
        await this._convertWebmToWav(webmPath, wavPath);
        transcribePath = wavPath;
        log(`EngineManager: WAV ready at ${wavPath}`);
      }

      // Delegate to active adapter
      // Route by the model the CALLER named, not by whatever is currently
      // selected. The renderer freezes a capture plan at record start and may
      // legitimately have fallen back to CPU while the user's selection is
      // still WebGPU; dispatching on activeAdapter in that case sent the audio
      // to the main-process WebGPU adapter, which throws, and lost it.
      const adapter = this._adapterForModel(options.model);
      let result = null;
      if (adapter === this.localSidecarAdapter) {
        result = await this._tryPersistentHost(transcribePath, options.model);
      }
      if (!result) {
        result = await adapter.transcribe(transcribePath, {
          model: options.model,
          language: options.language,
        });
        if (adapter === this.localSidecarAdapter) {
          const route = this._lastPersistentRoute;
          result = { ...result, persistent: false, ...(route && route.modelId === options.model && route.reason ? { persistentFallback: route.reason } : {}) };
        }
      }

      // "Nothing heard" leaves the previous result recallable, like the clipboard.
      if (result.text?.trim()) {
        this.lastTranscription = result.text;
        this.lastTranscriptionMeta = {
          processingTime: result.processingTime,
          engine: result.engine,
          language: result.language,
          model: result.model,
          ...(typeof result.persistent === 'boolean' ? { persistent: result.persistent } : {}),
          ...(result.persistentFallback ? { persistentFallback: result.persistentFallback } : {}),
        };
        this._notifyPopup();
      }

      return {
        success: true,
        text: result.text,
        processingTime: result.processingTime,
        engine: result.engine,
        language: result.language,
        model: result.model,
      };

    } catch (error) {
      log('EngineManager: processAudio failed:', error);
      return {
        success: false,
        text: '',
        processingTime: 0,
        engine: `${this.activeAdapterName} (error)`,
        error: error.message,
        // Why it failed, when the adapter knows: loader-unavailable,
        // model-unavailable, not-installed or damaged.
        ...(error.code && typeof error.code === 'string' ? { code: error.code } : {}),
      };
    } finally {
      // Always clean up temp files
      this._cleanupTempFile(webmPath);
      if (wavPath) this._cleanupTempFile(wavPath);
    }
  }

  /**
   * One live chunk: raw 16 kHz mono float PCM in, text out. No webm and no ffmpeg:
   * the PCM is wrapped as a 16-bit WAV and goes to the adapter that runs the
   * model (CPU sidecar or remote server). Never touches `lastTranscription`:
   * the stitched result is stored by the renderer when the session stops.
   *
   * The WebGPU model runs in the capture window, so it is refused here.
   * Never throws. Logs sizes only (the text is dictation).
   *
   * @param {Float32Array} pcm
   * @param {{model?: string, language?: string}} [options]
   * @returns {Promise<{success: boolean, text: string, processingTime: number, error?: string, code?: string}>}
   */
  async processPcm(pcm, options = {}) {
    const result = await this._processPcm(pcm, options);
    this._noteDictation(options.model, result);
    return result;
  }

  async _processPcm(pcm, options = {}) {
    const started = Date.now();
    const failure = (error, code) => ({
      success: false, text: '', processingTime: Date.now() - started, error, ...(code ? { code } : {}),
    });
    let wavPath = null;
    try {
      if (!(pcm instanceof Float32Array) || pcm.length === 0) {
        return failure('live chunk: expected non-empty 32-bit float PCM', 'bad-input');
      }
      const adapter = this._adapterForModel(options.model);
      if (adapter === this.webgpuAdapter) {
        return failure('Live transcribe for this model runs in the capture window, not here.', 'live-unsupported');
      }
      if (adapter === this.remoteAdapter && !adapter.isConfigured) {
        return failure('Remote endpoint not configured. Please configure in Settings.', 'not-configured');
      }

      wavPath = path.join(
        os.tmpdir(),
        `mvp-echo-audio-live-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.wav`,
      );
      const wav = encodeWav16(pcm, LIVE_SAMPLE_RATE);
      fs.writeFileSync(wavPath, wav);
      log(`EngineManager: live chunk ${options.seq ?? '?'}: ${pcm.length} samples, ${wav.length} bytes`);

      // As in recorded mode: the resident CPU host first, so the model is not loaded for every chunk.
      let result = adapter === this.localSidecarAdapter ? await this._tryPersistentHost(wavPath, options.model) : null;
      if (!result) result = await adapter.transcribe(wavPath, {
        model: options.model,
        language: options.language,
        ...(adapter === this.remoteAdapter ? { filename: 'chunk.wav', contentType: 'audio/wav' } : {}),
      });
      return {
        success: true,
        text: result.text || '',
        processingTime: result.processingTime ?? Date.now() - started,
      };
    } catch (error) {
      log('EngineManager: live chunk failed:', error && error.message);
      return failure(
        (error && error.message) || 'live chunk failed',
        error && typeof error.code === 'string' ? error.code : undefined,
      );
    } finally {
      if (wavPath) this._cleanupTempFile(wavPath);
    }
  }

  /**
   * Tell the renderer to tear down the WebGPU worker.
   *
   * Switching away from a WebGPU model used to leave the orchestrator fully
   * loaded — encoder + decoder sessions, GPU buffers and the un-revoked model
   * blob, roughly 2.5GB — resident and idle for the rest of the session, doing
   * nothing. Nothing in the manager ever reached the renderer's dispose().
   */
  _releaseWebGpuOrchestrator() {
    const hidden = this._getHiddenWindow();
    if (hidden && !hidden.isDestroyed()) {
      log('EngineManager: releasing WebGPU orchestrator (switched to a non-GPU engine)');
      hidden.webContents.send('webgpu:dispose-orchestrator');
    }
  }


  // ── Selection controller hooks ──

  /** Attach the controller. `switchModel` then goes through it. */
  setSelectionController(selection) {
    this._selection = selection || null;
  }

  /** Tell the capture window to drop its loaded GPU model. */
  releaseGpu() {
    this._releaseWebGpuOrchestrator();
  }

  /** Subscribe to the capture window's load reports: `{kind: 'ready'|'failed', modelId, ...}`. Returns the unsubscribe. */
  onGpuReport(fn) {
    this._gpuListeners.add(fn);
    return () => this._gpuListeners.delete(fn);
  }

  _emitGpu(report) {
    for (const fn of [...this._gpuListeners]) {
      try { fn(report); } catch (err) { log('EngineManager: a load-report listener failed:', err && err.message); }
    }
  }

  /** The controller learns how a dictation on a model ended (probation). Never throws. */
  _noteDictation(modelId, result) {
    if (!this._selection || !result) return;
    try {
      this._selection.noteDictation({
        modelId: modelId || (this.state && this.state.modelId) || null,
        success: result.success === true,
        code: result.code,
      });
    } catch (err) {
      log('EngineManager: probation bookkeeping failed:', err && err.message);
    }
  }

  /**
   * A kept recording is retried on the model now in use when the model it was
   * recorded for is no longer the active one (it failed, or the user moved on).
   * Only CPU and server targets can be rerouted here: a GPU model runs in the
   * capture window, which makes that choice itself from `model:selection`.
   */
  _rerouteRetry(options = {}) {
    if (!options.retry || !options.model || !this.state) return options;
    const choices = choicesOf(this.state);
    const active = choices.recorded;
    if (options.model === choices.recorded || options.model === choices.live || engineForModel(active) === 'webgpu') return options;
    log(`EngineManager: retry rerouted from ${options.model} to ${active}: the recorded model is not the one in use`);
    return { ...options, model: active, rerouted: true };
  }

  /**
   * Make `modelId` THE selection after its load proof passed (or, for a restore,
   * without one): bookkeeping in the adapter, the record, the file on disk, and
   * the previous engine's runtime released. The only writer besides the legacy
   * path below. Failures are failures: the record is left as it was.
   *
   * @param {string} modelId
   * @param {{ready?: boolean}} [opts]  ready: true = the proof passed (status 'ready'); false = a restore, the status follows the capture window's reports
   * @returns {Promise<{success: boolean, modelId?: string, previous?: string, error?: string, code?: string}>}
   */
  async commitModel(modelId, { ready = true, mode, resident = false } = {}) {
    const row = rowFor(resolveRegistry(this._registryOpt), modelId);
    const selectable = selectability(row);
    if (!selectable.ok) return { success: false, error: selectable.reason, code: selectable.code };
    // With no mode, both modes that this model can serve. `resident` changes no choice at all.
    const served = this._modesFor(modelId);
    const modes = mode === undefined ? served : served.filter((m) => m === mode);
    if (!resident && !modes.length) {
      return { success: false, error: `${(row && row.short) || modelId} cannot be used for that mode.`, code: 'mode-unsupported' };
    }

    let previous = this.state || createState();
    if (this._stateUnread) {
      const stored = this._loadEngineState();
      if (!this._stateUnread && stored) previous = { ...previous, ...stored };
    }
    const engine = engineForModel(modelId);
    try {
      if (engine === 'webgpu') await this.webgpuAdapter.switchModel(modelId);
      else if (engine === 'local') await this.localSidecarAdapter.switchModel(modelId);
      else this.remoteAdapter.configure({ model: modelId });
    } catch (error) {
      return { success: false, error: error.message, ...(error.code && typeof error.code === 'string' ? { code: error.code } : {}) };
    }
    let next;
    try {
      const moved = resident ? reside(previous, modelId) : choose(previous, modelId, modes);
      next = { ...moved, userSelectSeq: (previous.userSelectSeq || 0) + 1 };
    } catch (error) {
      log('EngineManager: refusing an invalid selection:', error.message);
      return { success: false, error: error.message };
    }
    // A swap is under way from this moment: a second one must not supersede it.
    if (resident && !ready) next = applyModelReady(next, false);
    // A choice that leaves another mode's GPU model resident proves nothing about that model.
    if (ready && next.modelId === modelId) {
      next = engine === 'webgpu' ? applyModelReady(next, true) : applyProof(next, { modelId, ok: true });
      if (engine === 'webgpu') this.webgpuAdapter.modelManager.setReady(true, modelId);
    }
    ++this._switchGen;
    this._pendingSwitch = null;
    this._applyState(next);
    this._saveEngineState(next);
    log(`EngineManager: ${resident ? 'loading' : `selected for ${modes.join(' and ')}`} ${modelId} (resident ${next.modelId}, engine ${next.engine})`);
    if (previous.engine === 'webgpu' && next.engine !== 'webgpu') this._releaseWebGpuOrchestrator();
    return { success: true, modelId, previous: previous.modelId };
  }

  /** The modes a model can serve: registry data; a model with no row (a server's) serves both. */
  _modesFor(modelId) {
    const row = rowFor(resolveRegistry(this._registryOpt), modelId);
    return row && Array.isArray(row.modes) ? row.modes : MODES;
  }

  /** A CPU or server model's load proof ended (boot-time proof of the restored choice). Not persisted. */
  noteProof({ modelId, ok, message } = {}) {
    if (!this.state) return;
    const next = applyProof(this.state, { modelId, ok, message });
    if (next !== this.state && !sameVisibleState(this.state, next)) this._applyState(next);
  }

  /**
   * Select a model. The most recent selection is THE selection.
   *
   * The choice is committed and persisted immediately, before any adapter or
   * network work, and nothing that happens afterwards can undo it.
   *
   * It used to run the engine-side switch FIRST and record the choice only if
   * that succeeded. So against a server with no `/v1/models/switch` route —
   * MVP-Bridge 1.0.0 returns 404, and its own `openapi.json` lists only
   * `/health`, `/v1/models` and `/v1/audio/transcriptions` — clicking the
   * hosted model did nothing whatsoever: no selection, no error the user could
   * see, and the app quietly still on the previous engine. The same shape lost
   * a WebGPU selection whenever the orchestrator was slow to start.
   *
   * Engine-side work can still fail. That is a `warning` reported against a
   * selection that stands, not a reason to overrule the person who clicked.
   *
   * @param {string} modelId
   * @returns {Promise<{success: boolean, modelId?: string, warning?: string, error?: string}>}
   */
  async switchModel(modelId) {
    // With the controller (always, in the app) this is only a wrapper: the click
    // is a `model:select` job, and this resolves when that job ends.
    if (this._selection) return this._selection.switchAndWait(modelId);
    return this._switchWithoutController(modelId);
  }

  /**
   * Commit-first selection, kept for a bare manager (unit tests): no download, no
   * load proof, so no controller to run them. The app never takes this path.
   */
  async _switchWithoutController(modelId) {
    // A row the registry says this build cannot run is refused before anything
    // changes: the current selection keeps working and the row's own reason is
    // what the user reads. Unknown ids and remote ids are not the registry's to refuse.
    const row = rowFor(resolveRegistry(this._registryOpt), modelId);
    const selectable = selectability(row);
    if (!selectable.ok) {
      log(`EngineManager: refusing ${modelId}: ${selectable.reason}`);
      return { success: false, error: selectable.reason, code: selectable.code };
    }

    const start = Date.now();
    let previous = this.state || createState();
    // If the record could not be read at startup, `previous` is a stand-in.
    // Build on the real one when it can be read, so a save does not replace it.
    if (this._stateUnread) {
      const stored = this._loadEngineState();
      if (!this._stateUnread && stored) previous = { ...previous, ...stored };
    }
    let nextState;
    try {
      // userSelectSeq makes every explicit switch visibly different, including
      // re-selecting the current model, which is how the user asks for a retry.
      nextState = {
        ...choose(previous, modelId, this._modesFor(modelId)),
        userSelectSeq: (previous.userSelectSeq || 0) + 1,
      };
    } catch (error) {
      // Only an impossible engine/model pair reaches here, which is a
      // programming error rather than anything the user did.
      log('EngineManager: refusing an invalid selection:', error.message);
      return { success: false, error: error.message };
    }

    this._applyState(nextState);
    this._saveEngineState(nextState);
    log(`EngineManager: selected ${modelId} (engine ${nextState.engine})`);

    // Claim this switch BEFORE the await. Engine-side work is slow — a model
    // load, or a server call with a 60s timeout — so a user who changes their
    // mind has both switches in flight at once. The record is already correct
    // (committed before the await, last write wins), but without this the
    // superseded switch still runs its activation afterwards: abandoning GPU
    // for CPU would still fire webgpu:init-orchestrator and load 1.2GB for a
    // model the user walked away from.
    const gen = ++this._switchGen;

    const isCurrent = () => gen === this._switchGen;

    // Timing only. A newer switch replaces or clears this, so a superseded
    // switch never reports a value.
    const timed = { start, modelId, engine: nextState.engine };
    this._pendingSwitch = null;
    if (nextState.engine === 'webgpu') {
      const alreadyLoaded = previous.engine === 'webgpu'
        && previous.modelId === modelId && previous.status === 'ready';
      // A loaded orchestrator sends no new report, so there is nothing to wait for.
      if (alreadyLoaded) this._markSwitch(timed, 'already_ready');
      else this._pendingSwitch = timed;
    }

    try {
      const done = await this._activateSelection(nextState, isCurrent);
      if (!isCurrent()) {
        log(`EngineManager: ${modelId} was superseded mid-switch; its activation was skipped`);
        return { success: true, modelId, superseded: true };
      }
      if (timed.engine !== 'webgpu') this._markSwitch(timed, 'activation_complete');
      return { success: true, modelId, ...(done === false ? { superseded: true } : {}) };
    } catch (error) {
      log(`EngineManager: switching to ${modelId} failed: ${error.message}`);
      // A failure, not a success with a note (`warning` stays for older readers of this path).
      return { success: false, modelId, error: error.message, warning: error.message, code: error.code || 'switch-failed' };
    }
  }

  /**
   * Do the engine-side work a selection implies, after it has been committed.
   *
   * Throwing from here means "the selection is recorded but something about it
   * is not working" — never "the selection did not happen".
   */
  async _activateSelection({ engine, modelId }, isCurrent = () => true) {
    if (engine === 'webgpu') {
      await this.webgpuAdapter.switchModel(modelId);
      // Re-check at the side effect, not merely at the end. Loading the model is
      // the expensive, hard-to-undo part; by the time the adapter's switch
      // resolves the user may already be on another engine, and telling the
      // renderer to spin up a 1.2GB orchestrator then is the automatic
      // behaviour this whole branch exists to remove.
      if (!isCurrent()) return false;
      const hidden = this._getHiddenWindow();
      if (hidden && !hidden.isDestroyed()) {
        hidden.webContents.send('webgpu:init-orchestrator');
      }
      return true;
    }

    // Moving off the GPU releases its orchestrator regardless of what follows —
    // the user is not on WebGPU any more, whether or not the new engine works.
    this._releaseWebGpuOrchestrator();

    if (engine === 'local') {
      await this.localSidecarAdapter.switchModel(modelId);
      return;
    }

    // Keep the adapter's own notion of the model in step with the selection
    // even when the server has no switch route to accept it.
    this.remoteAdapter.configure({ model: modelId });

    try {
      await this.remoteAdapter.switchModel(modelId);
    } catch (error) {
      // A server that cannot switch models is not a problem with the model the
      // user picked — single-model deployments serve it regardless, and the
      // transcription request names the model anyway. Warning about it would
      // put a red flag on a selection that works perfectly.
      if (error.unsupported) {
        log(`EngineManager: ${error.message}; ${modelId} stands as the selection`);
        return;
      }
      throw error;
    }
  }

  /**
   * List models from both adapters so the UI always shows the full picture.
   * Only the active adapter's model can show "loaded"; the other is "available".
   * @returns {Promise<Array>}
   */
  async listModels() {
    const [remoteModels, localModels, webgpuModels] = await Promise.all([
      this.remoteAdapter.listModels().catch(() => []),
      this.localSidecarAdapter.listModels().catch(() => []),
      this.webgpuAdapter.listModels().catch(() => []),
    ]);

    const adjustState = (models, adapterName) =>
      models.map(m => ({
        ...m,
        state: (this.activeAdapterName !== adapterName && m.state === 'loaded')
          ? 'available' : m.state,
      }));

    return [
      ...adjustState(remoteModels, 'remote'),
      ...adjustState(localModels, 'local-sidecar'),
      ...adjustState(webgpuModels, 'webgpu'),
    ];
  }

  /**
   * Get the last transcription and its metadata (for popup recall).
   * @returns {{text: string, processingTime?: number, engine?: string, language?: string, model?: string}}
   */
  getLastTranscription() {
    return {
      text: this.lastTranscription,
      ...this.lastTranscriptionMeta,
    };
  }

  // ── IPC Registration ──

  /**
   * Register all IPC handlers needed by the renderer.
   *
   * Maintains backward compatibility with the channels that CaptureApp.tsx,
   * SettingsPanel.tsx, and preload.js already use.
   *
   * @param {Object} windows
   * @param {BrowserWindow} windows.hiddenWindow - Hidden capture window.
   * @param {function} windows.getPopupWindow     - Getter for popup window (may be null).
   */
  setupIPC(windows = {}) {
    this._getPopupWindow = windows.getPopupWindow || (() => null);
    this._getHiddenWindow = windows.getHiddenWindow || (() => null);

    // Give the WebGPU adapter a getter so GPU probes work whenever the
    // hidden window happens to be ready, even if setupIPC ran first.
    this.webgpuAdapter.setHiddenWindowGetter(this._getHiddenWindow);

    // ── Cloud config (used by SettingsPanel) ──

    ipcMain.handle('cloud:get-config', async () => {
      // Wait for initialize() to finish restoring selectedModelId so the
      // renderer's startup config-load doesn't see stale defaults.
      await this._readyPromise;
      return this.getCloudConfig();
    });

    ipcMain.handle('cloud:configure', async (_event, config) => {
      try {
        return this.configureEndpoint(config);
      } catch (error) {
        log('EngineManager: cloud:configure failed:', error.message);
        return { success: false, error: error.message };
      }
    });

    // Reports what was OBSERVED, and nothing more. The renderer turns this into
    // a label via endpointStatusLabel(); it must never have to guess.
    ipcMain.handle('cloud:test-connection', async () => {
      log('EngineManager: Testing connection...');
      const result = await this.remoteAdapter.isAvailable();

      if (!result.available) {
        log(`EngineManager: connection test failed (status ${result.status ?? 'none'}): ${result.error}`);
        return {
          success: false,
          status: result.status ?? null,
          error: result.error || 'Server not reachable',
          modelCount: null,
        };
      }

      const health = await this.remoteAdapter.getHealth().catch(() => null);
      log(`EngineManager: connection test OK (${result.modelCount ?? '?'} model(s) offered)`);

      return {
        success: true,
        status: result.status ?? 200,
        error: null,
        modelCount: result.modelCount ?? null,
        health,
      };
    });

    // ── Engine operations ──

    // Initial sync. The push channel ('engine:state') only fires on a change,
    // so a window that opens later needs to be able to ask once.
    ipcMain.handle('engine:get-state', async () => {
      await this._readyPromise;
      if (!this.state) return null;
      // The CPU row also says whether the resident host serves it, and why not when it does not.
      return this.state.engine === 'local'
        ? { ...this.state, persistentHost: this.getPersistentState(this.state.modelId) }
        : this.state;
    });

    // ── Audio processing (used by CaptureApp via preload) ──

    ipcMain.handle('processAudio', async (_event, audio, options) => {
      log('EngineManager: Processing audio, bytes:', audio?.byteLength ?? audio?.length ?? 0);
      // processAudio reports every failure, bad input included, as a result.
      return await this.processAudio(audio, options || {});
    });

    // ── Popup transcription recall ──

    ipcMain.handle('get-last-transcription', async () => {
      return this.getLastTranscription();
    });

    // ── WebGPU adapter operations ──

    // The cached probe answers; only `{refresh: true}` (an explicit Retry) re-probes.
    ipcMain.handle('webgpu:check-availability', async (_event, opts) => {
      return this.webgpuAdapter.checkAvailability({ refresh: Boolean(opts && opts.refresh) });
    });

    // Notify main that parakeet.js model is loaded in renderer
    ipcMain.handle('webgpu:model-ready', async (_event, report) => {
      // A bare boolean (today) or `{ready, modelId}`. Without a model id, the
      // selected model is the one that loaded.
      const named = report !== null && typeof report === 'object';
      const ready = named ? !!report.ready : report;
      const selectedGpuId = this.state && this.state.engine === 'webgpu' ? this.state.modelId : undefined;
      const readyId = (named && report.modelId) || selectedGpuId;
      this._emitGpu({ kind: 'ready', ready: !!ready, modelId: (named && report.modelId) || null, selectedId: selectedGpuId });
      // A report about a model other than the selected one is stale (the user
      // switched while it loaded or while a session held it). Applying it would
      // label the selected model ready on the strength of another's files.
      if (selectedGpuId && readyId !== selectedGpuId) {
        log(`EngineManager: ignoring a stale model-ready report for ${readyId} (selected: ${selectedGpuId})`);
        return { success: true, ignored: true };
      }
      this.webgpuAdapter.modelManager.setReady(ready, readyId);
      // Fold it into the record and rebroadcast. This is the one fact main
      // cannot observe for itself, and without it `status` sat at 'unknown'
      // forever — so planCapture kept falling back to CPU with "GPU model still
      // loading" immediately after the orchestrator reported it was ready.
      if (this.state) {
        const next = applyModelReady(this.state, ready);
        // Broadcast only a change someone can see. The renderer re-inits on
        // broadcasts, so rebroadcasting an identical record after a failed load
        // made each failure cause the next attempt (CW-01).
        if (!sameVisibleState(this.state, next)) this._applyState(next);
        this._markModelReady(ready);
      }
      return { success: true };
    });

    // Bytes arriving for a model download. THE ONLY WRITER of download
    // progress — both producers (the renderer's hub download and the on-disk
    // store, which runs in this process) come through here, so "one owner"
    // survives either of them going live without a second migration.
    //
    // Deliberately NOT persisted: _saveEngineState is not called. A percentage
    // is an observation about right now, not a choice, and a 47% that reached
    // disk would be read back on the next launch as a download that is not
    // running. (engine-state.js normalizes that on restore anyway — this is the
    // belt to that braces.)
    ipcMain.handle('webgpu:download-progress', async (_event, payload) => {
      this.reportDownloadProgress(payload);
      return { success: true };
    });

    ipcMain.handle('webgpu:model-failed', async (_event, failure) => {
      this._emitGpu({ kind: 'failed', modelId: (failure && failure.modelId) || null, failure: failure || {} });
      this.noteModelFailed(failure || {});
      return { success: true };
    });

    // WebGPU transcription result from renderer (for popup recall)
    ipcMain.handle('webgpu:store-transcription', async (_event, result) => {
      if (!result || typeof result !== 'object') {
        return { success: false, error: 'No transcription received' };
      }
      this.lastTranscription = result.text || '';
      this.lastTranscriptionMeta = {
        processingTime: result.processingTime,
        engine: result.engine,
        language: result.language,
        model: result.model,
      };
      this._notifyPopup();
      // A GPU dictation that produced a result is that model's proof of use.
      this._noteDictation(result.model, { success: true });
      return { success: true };
    });

  }

  // ── Private helpers ──

  /**
   * Notify the popup window of a new transcription, if it exists and is not destroyed.
   */
  _notifyPopup() {
    try {
      const popup = this._getPopupWindow ? this._getPopupWindow() : null;
      if (popup && !popup.isDestroyed()) {
        popup.webContents.send('transcription-updated', {
          text: this.lastTranscription,
          ...this.lastTranscriptionMeta,
        });
      }
    } catch (_e) {
      // Popup may have been closed; ignore
    }
  }

  /**
   * Remove orphaned mvp-echo-audio-* temp files from previous sessions.
   * Only deletes files older than 5 minutes to avoid racing with an
   * in-flight transcription.
   */
  _cleanupOrphanedTempFiles() {
    try {
      const tmpDir = os.tmpdir();
      const files = fs.readdirSync(tmpDir).filter(f => f.startsWith('mvp-echo-audio-'));
      if (files.length === 0) return;

      const cutoff = Date.now() - 5 * 60 * 1000; // 5 min ago
      let cleaned = 0;
      for (const file of files) {
        try {
          const fullPath = path.join(tmpDir, file);
          const stat = fs.statSync(fullPath);
          if (stat.mtimeMs < cutoff) {
            fs.unlinkSync(fullPath);
            cleaned++;
          }
        } catch (_e) { /* skip individual file errors */ }
      }
      if (cleaned > 0) log(`EngineManager: Cleaned up ${cleaned} orphaned temp file(s)`);
    } catch (error) {
      log('EngineManager: Orphan cleanup failed:', error.message);
    }
  }

  /**
   * Delete a temp file, logging but not throwing on failure.
   * @param {string} filePath
   */
  _cleanupTempFile(filePath) {
    try {
      if (fs.existsSync(filePath)) {
        fs.unlinkSync(filePath);
      }
    } catch (error) {
      log('EngineManager: Failed to clean up temp file:', error.message);
    }
  }

  /**
   * Find ffmpeg.exe in the bundle.
   * @returns {string|null} Absolute path to ffmpeg.exe or null if not found.
   */
  _getFfmpegPath() {
    const candidates = [
      path.join(process.resourcesPath || '', 'sherpa-onnx-bin', 'ffmpeg.exe'),
      path.join(__dirname, '../../sherpa-onnx-bin', 'ffmpeg.exe'),
    ];
    for (const p of candidates) {
      if (fs.existsSync(p)) return p;
    }
    return null;
  }

  /**
   * Convert WebM to 16kHz mono WAV using ffmpeg.
   * @param {string} webmPath - Input WebM file path
   * @param {string} wavPath - Output WAV file path
   * @returns {Promise<void>}
   */
  async _convertWebmToWav(webmPath, wavPath) {
    const ffmpegPath = this._getFfmpegPath();
    if (!ffmpegPath) {
      throw new Error('ffmpeg.exe not found in bundle');
    }

    return new Promise((resolve, reject) => {
      const args = [
        '-i', webmPath,
        '-ar', '16000',      // 16 kHz sample rate
        '-ac', '1',          // mono
        '-f', 'wav',         // WAV format
        '-y',                // overwrite output
        wavPath
      ];

      log('EngineManager: Spawning ffmpeg:', ffmpegPath, args.join(' '));

      const child = trackChild(spawn(ffmpegPath, args, {
        windowsHide: true,
        timeout: 30000,
      }));

      let stderr = '';
      child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });

      child.on('error', (err) => {
        reject(new Error(`ffmpeg spawn failed: ${err.message}`));
      });

      child.on('close', (code) => {
        if (code !== 0) {
          log('EngineManager: ffmpeg stderr:', stderr);
          reject(new Error(`ffmpeg exited with code ${code}`));
          return;
        }
        if (!fs.existsSync(wavPath)) {
          reject(new Error('ffmpeg completed but WAV file not found'));
          return;
        }
        const wavSize = fs.statSync(wavPath).size;
        log(`EngineManager: ffmpeg conversion complete, WAV size: ${wavSize} bytes`);
        resolve();
      });
    });
  }
}

module.exports = { EngineManager };
