/**
 * Switching harness (switching-plan section 3a): REAL registry (sizes scaled),
 * installer, model-ipc, loopback model server, engine-manager, all three
 * adapters, loaders and engine-state persistence in a temp userData; fakes only
 * at the edges (fetch, sherpa spawn, the hidden capture window, a remote server).
 *
 * Load this FIRST in a test file: it installs the electron stub, a capturing
 * logger and the spawn patch before any app module is required.
 *
 * `select(id)` is "what a click does". Today that is an orchestration the
 * RENDERER owns (SettingsPanel: model:install, then engine:switch-model, with the
 * radio moved on any success reply); it is emulated here step for step and
 * labelled `via: 'legacy'`. Once the main-process controller exists
 * (`app/main/model-selection.js`, channel `model:select`, push `model:selection`)
 * `wireSelection()` below is the ONE place to connect it; `select` then goes
 * through it (`via: 'controller'`) and the same assertions apply unchanged.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const util = require('util');

// ── Edge installs, before any app module loads ──────────────────────────────

const LOG = [];
const loggerPath = require.resolve('../app/main/logger.js');
require.cache[loggerPath] = {
  id: loggerPath,
  filename: loggerPath,
  loaded: true,
  exports: { log: (...a) => { LOG.push(util.format(...a)); }, clearLog: () => {}, getLogPath: () => '/dev/null' },
};

const ipc = { userData: null, handlers: new Map() };
const electronId = require.resolve('electron');
require.cache[electronId] = {
  id: electronId,
  filename: electronId,
  loaded: true,
  exports: {
    app: {
      getPath: (name) => (name === 'userData' ? ipc.userData : os.tmpdir()),
      getVersion: () => '0.0.0-e2e',
      isPackaged: false,
      on: () => {},
      whenReady: () => Promise.resolve(),
    },
    ipcMain: {
      handle: (channel, fn) => ipc.handlers.set(channel, fn),
      on: () => {},
      removeHandler: (channel) => ipc.handlers.delete(channel),
    },
    BrowserWindow: class {},
    net: {},
  },
};

const { installSpawnPatch, setActiveSherpa, createFakeSherpa, SENTINEL } = require('./fake-sherpa');
installSpawnPatch();

const { createRegistry } = require('../app/stt/model-registry');
const DATA = require('../app/stt/model-registry.json');
const store = require('../app/main/model-store');
const { createModelIpc } = require('../app/main/model-ipc');
const { createModelServer } = require('../app/main/model-server');
const { EngineManager } = require('../app/stt/engine-manager');
const { scaleDoc, createFakeModelHost } = require('./fake-model-host');
const { FakeCaptureWindow } = require('./fake-capture-window');
const { createFakeRemote } = require('./fake-remote');

// Fluid Pro GPU is unavailable in the shipped registry (2.67 GB), but it is the large sidecar-file GPU fixture these
// switching scenarios were built on. Only here, in the scaled fixture, it stays selectable.
const FIXTURE_ROWS = ['webgpu-fluid-speech-pro'];
const REGISTRY = createRegistry((() => {
  const doc = scaleDoc(DATA);
  for (const row of doc.models) {
    if (!FIXTURE_ROWS.includes(row.id)) continue;
    row.status = 'unproven';
    row.statusReason = 'Fixture row for the switching scenarios.';
    delete row.shortReason; delete row.blocked; delete row.blockerSource;
  }
  return doc;
})());
const REMOTE_ID = 'srv-a';
const BUNDLED_DIR = 'sherpa-onnx-nemo-parakeet-tdt_ctc-110m-en-int8';
const BINARY_NAME = process.platform === 'win32' ? 'MVP-Echo CPU Engine (sherpa-onnx).exe' : 'sherpa-onnx-offline';
const TERMINAL = new Set(['ready', 'failed']);

const tick = () => new Promise((r) => setImmediate(r));
const clone = (o) => JSON.parse(JSON.stringify(o));
const engineOf = (id) => (String(id).startsWith('webgpu-') ? 'webgpu' : String(id).startsWith('local-') ? 'local' : 'remote');

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_e) { return null; }
}

/** 0.1 s of a quiet tone: raw PCM, like the live route. */
const pcm = () => Float32Array.from({ length: 1600 }, (_, i) => 0.1 * Math.sin(i / 8));

/**
 * The single adaptation point for the main-process selection controller
 * (`app/main/model-selection.js`: channel `model:select`, push `model:selection`).
 * It attaches itself to the engine and model-ipc and registers its channels here.
 *
 * The window handed to it models one thing about the real capture worker: a new
 * `webgpu:load` for another model ABANDONS the load in flight (the fake window
 * has no abort of its own, so a held load is released the moment the next
 * request for a different model arrives).
 */
function wireSelection(h) {
  let mod;
  try { mod = require('../app/main/model-selection'); } catch (e) {
    if (e && e.code === 'MODULE_NOT_FOUND' && /model-selection/.test(e.message)) return null;
    throw e;
  }
  const create = mod.createModelSelection || mod.createSelection;
  if (typeof create !== 'function') return null;
  const window = {
    isDestroyed: () => false,
    webContents: {
      send: (channel, ...args) => {
        if (channel === 'webgpu:load') {
          for (const id of [...h.window.holds.keys()]) if (!args[0] || id !== args[0].modelId) h.window.releaseLoad(id);
        }
        return h.window.webContents.send(channel, ...args);
      },
    },
  };
  const sel = create({
    engine: h.engine,
    modelIpc: h.modelIpc,
    registry: REGISTRY,
    broadcast: h.broadcast,
    getHiddenWindow: () => window,
    log: (...a) => LOG.push(util.format(...a)),
  });
  if (sel && typeof sel.register === 'function') sel.register({ handle: (c, fn) => ipc.handlers.set(c, fn) });
  return sel;
}

/** Build every module over the harness's directories (first start and every restart). */
async function assemble(h) {
  ipc.userData = h.userData;
  ipc.handlers.clear();
  process.env.LOCALAPPDATA = h.localApp;
  process.resourcesPath = h.resources;

  h.engine = new EngineManager({ registry: REGISTRY });
  h.engine.persistentHost.enabled = false; // the model files here are fakes: never hand them to the real sherpa addon
  h.engine.remoteAdapter.maxRetries = 1;
  h.engine.remoteAdapter.retryBaseDelayMs = 1;
  h.engine.setStateBroadcaster((s) => {
    h.stateBroadcasts.push(clone(s));
    h.events.push({ seq: ++h.seq, kind: 'engine:state', modelId: s.modelId, status: s.status });
  });

  h.window = new FakeCaptureWindow({ invoke: (c, ...a) => h.invoke(c, ...a), getState: () => h.engine.state, registry: REGISTRY });
  h.window.faults = h.windowFaults;
  h.window.f16 = h.gpuF16 !== false;
  h.window.onAck = (modelId) => h.events.push({ seq: ++h.seq, kind: 'window-ack', modelId });
  h.engine.setupIPC({ getHiddenWindow: () => h.window, getPopupWindow: () => null });

  h.server = createModelServer({ dir: h.root });
  h.modelIpc = createModelIpc({
    root: h.root,
    registry: REGISTRY,
    engine: h.engine,
    fetchImpl: h.host.fetchImpl,
    broadcast: h.broadcast,
    startServer: () => h.server.start(),
    urlFor: (name) => h.server.urlFor(name),
    log: (...a) => LOG.push(util.format(...a)),
  });
  h.modelIpc.adopt();
  h.modelIpc.watchLocalUse();
  h.modelIpc.register({ handle: (c, fn) => ipc.handlers.set(c, fn) });
  ipc.handlers.set('model:ensure', async (_e, variant, modelId) => h.modelIpc.ensure(variant, modelId));
  ipc.handlers.set('webgpu:model-loaded', async (_e, loaded) => h.modelIpc.modelLoaded(loaded, { prune: true }));

  setActiveSherpa(h.sherpa);
  h.selection = wireSelection(h);
  await h.engine.initializeAndSignalReady();
  h.modelIpc.launchCheck();
  // CaptureApp's mount-time init: a restored GPU choice loads its model.
  if (h.engine.state.engine === 'webgpu') h.window.request(null);
  await h.window.idle();
}

/**
 * @param {object} [opts]
 * @param {string} [opts.selected='local-fast']  the starting selection S (installed and active before the test starts)
 * @param {string[]} [opts.preinstall]           rows installed (not selected) before the test starts
 */
async function createHarness({ selected = 'local-fast', preinstall = [] } = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'mvp-e2e-'));
  const h = {
    base,
    userData: path.join(base, 'userData'),
    localApp: path.join(base, 'local'),
    resources: path.join(base, 'resources'),
    registry: REGISTRY,
    broadcasts: [],
    stateBroadcasts: [],
    events: [],
    seq: 0,
    logStart: 0,
    radio: null,
    clickSeq: 0,
    selected,
    invoke: (channel, ...args) => {
      const fn = ipc.handlers.get(channel);
      if (!fn) throw new Error(`no ipc handler for ${channel}`);
      return fn({}, ...args);
    },
    hasController: () => ipc.handlers.has('model:select'),
  };
  Object.assign(h, methods);
  h.root = store.modelDir({ localAppData: h.localApp });
  h.broadcast = (channel, payload) => {
    h.broadcasts.push({ channel, payload: clone(payload) });
    h.events.push({ seq: ++h.seq, kind: 'broadcast', channel, index: h.broadcasts.length - 1 });
    for (const w of h.waiters) w();
  };
  h.waiters = new Set();
  h.windowFaults = new Map();

  for (const d of [h.userData, h.localApp, h.root]) fs.mkdirSync(d, { recursive: true });
  // The bundled CPU model and the (empty) sherpa binary the manager resolves from resourcesPath.
  const binDir = path.join(h.resources, 'sherpa-onnx-bin');
  const modelDir = path.join(h.resources, 'sherpa_onnx_models', BUNDLED_DIR);
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(modelDir, { recursive: true });
  fs.writeFileSync(path.join(binDir, BINARY_NAME), '');
  fs.writeFileSync(path.join(modelDir, 'model.int8.onnx'), Buffer.alloc(64, 1));
  fs.writeFileSync(path.join(modelDir, 'tokens.txt'), 'a 0\n');

  h.host = createFakeModelHost({ registry: REGISTRY, store });
  h.sherpa = createFakeSherpa({ registry: REGISTRY, root: h.root, binaryPath: path.join(binDir, BINARY_NAME) });
  h.remoteServer = await createFakeRemote({ models: [REMOTE_ID] });

  await assemble(h);
  h.engine.configureEndpoint({ endpointUrl: h.remoteServer.url });

  // Seed S through the real code: install (fake host), select, load.
  if (selected !== 'local-fast') {
    if (engineOf(selected) !== 'remote') await h.installRow(selected);
    const r = await h.engine.switchModel(selected);
    if (!r.success) throw new Error(`seeding ${selected}: ${r.error}`);
    await h.window.idle();
    await h.settle();
  }
  for (const id of preinstall) if (!(await h.isInstalled(id))) await h.installRow(id);
  h.begin();
  return h;
}

const methods = {
  /** Zero every counter the assertions read; the world (disk, state) is kept. */
  begin() {
    this.host.reset();
    this.sherpa.reset();
    this.broadcasts.length = 0;
    this.stateBroadcasts.length = 0;
    this.events.length = 0;
    this.window.reports.length = 0;
    this.window.received.length = 0;
    this.window.specErrors.length = 0;
    this.logStart = LOG.length;
    this.radio = this.engine.state ? this.engine.state.modelId : null;
  },

  logs() { return LOG.slice(this.logStart); },

  async installRow(id) {
    const r = await this.modelIpc.install(id, undefined, { wait: true });
    if (!r.success) throw new Error(`installing ${id}: ${r.error}`);
    return r;
  },

  async isInstalled(id) {
    const e = (await this.modelIpc.catalog()).models.find((m) => m.id === id);
    return Boolean(e && e.state === 'installed');
  },

  async settle() {
    for (let i = 0; i < 3; i++) {
      await this.window.idle();
      for (let k = 0; k < 5; k++) await tick();
    }
  },

  snapshot() {
    return {
      state: clone(this.engine.state),
      persisted: readJson(path.join(this.userData, 'engine-state.json')),
      installs: readJson(path.join(this.root, 'installed.json')),
      fetches: this.host.count(),
      radio: this.radioNow(),
    };
  },

  /** What the picker's radio shows. Legacy: moved by any success reply. Controller: the pushed `active`. */
  radioNow() {
    if (this.hasController()) {
      const last = [...this.broadcasts].reverse().find((b) => b.channel === 'model:selection');
      if (last && last.payload && last.payload.active) return last.payload.active.modelId;
    }
    return this.radio;
  },

  /**
   * A dictation routed the way the app routes it. CPU and server go through
   * `engine.processPcm` (the same adapter.transcribe the batch route uses, minus
   * the ffmpeg step, so the suite does not need ffmpeg); GPU goes to the window.
   * @returns {{ok: boolean, words: number, error?: string, code?: string}}
   */
  async dictate(id) {
    if (engineOf(id) === 'webgpu') {
      const r = await this.window.transcribe(id);
      const words = r.success ? r.text.trim().split(/\s+/).filter(Boolean).length : 0;
      return { ok: r.success && words > 0, words, error: r.error };
    }
    const r = await this.engine.processPcm(pcm(), { model: id });
    const words = r.success ? (r.text || '').trim().split(/\s+/).filter(Boolean).length : 0;
    return { ok: r.success && words > 0, words, error: r.error, code: r.code };
  },

  /**
   * One click on row `id`.
   * @param {object} [o]
   * @param {boolean} [o.panelAlive=true]  false = the Settings panel is gone before the download ends
   * @returns {Promise<{via, kind: 'ready'|'failed'|'refused'|'idle', phase?, reason?, reply?}>}
   */
  async select(id, { panelAlive = true } = {}) {
    if (this.hasController()) return this._selectViaController(id);
    return this._selectLegacy(id, panelAlive);
  },

  /** SettingsPanel.handleSelect / runInstall / selectModel, step for step. */
  async _selectLegacy(id, panelAlive) {
    const click = ++this.clickSeq; // a later manual click clears every earlier "download, then switch"
    const catalog = await this.modelIpc.catalog();
    const entry = catalog.models.find((m) => m.id === id) || null;
    const out = (o) => ({ via: 'legacy', ...o });

    const unavailable = entry && entry.status === 'unavailable';
    if (!unavailable && entry && entry.group !== 'remote' && !entry.bundled && ['not-installed', 'damaged', 'partial', 'failed', 'missing'].includes(entry.state)) {
      const r = await this.modelIpc.install(id, entry.variant, { wait: true });
      if (!r.success) return out({ kind: 'failed', phase: 'downloading', reason: r.error || 'install failed', reply: r });
      // The follow-up switch lives in a panel ref: gone with the panel, cleared by a later click.
      if (!panelAlive) return out({ kind: 'idle', reason: 'the panel closed before the download ended; nothing switched' });
      if (click !== this.clickSeq) return out({ kind: 'idle', reason: 'a later click cancelled the pending switch' });
    }
    const reply = await this.engine.switchModel(id);
    if (reply && reply.success) this.radio = id; // SettingsPanel moves the radio on ANY success, superseded or not
    // No wait for the GPU load: the panel gets its reply at once (callers use settle()).
    if (!reply || reply.success === false) {
      const refused = reply && reply.code === 'model-unavailable';
      return out({ kind: refused ? 'refused' : 'failed', phase: 'loading', reason: reply && reply.error, reply });
    }
    return out({ kind: 'ready', reply });
  },

  /** `model:select` + the pushed `model:selection` jobs (switching-plan contract). */
  async _selectViaController(id) {
    const reply = await this.invoke('model:select', id);
    const out = (o) => ({ via: 'controller', reply, ...o });
    if (!reply || reply.accepted === false) {
      return out({ kind: 'refused', reason: reply && reply.reason, code: reply && reply.code });
    }
    const seen = [];
    const terminal = () => {
      for (const b of this.broadcasts) {
        if (b.channel !== 'model:selection') continue;
        const job = b.payload && b.payload.jobs && b.payload.jobs[id];
        if (!job) continue;
        seen.push(job.phase);
        if (TERMINAL.has(job.phase) || (job.phase === 'idle' && seen.some((p) => p !== 'idle'))) return job;
      }
      return null;
    };
    const deadline = Date.now() + 30000;
    let job = terminal();
    while (!job && Date.now() < deadline) {
      await new Promise((resolve) => { const w = () => { this.waiters.delete(w); resolve(); }; this.waiters.add(w); setTimeout(w, 50); });
      seen.length = 0;
      job = terminal();
    }
    await this.settle();
    if (!job) return out({ kind: 'idle', reason: 'no terminal phase was ever pushed' });
    if (job.phase === 'ready') return out({ kind: 'ready', job });
    if (job.phase === 'failed') return out({ kind: 'failed', phase: job.phase && job.code ? job.phaseName || job.failedPhase || job.phase : job.phase, reason: job.reason, job });
    return out({ kind: 'idle', reason: 'the job ended idle (superseded)', job });
  },

  /** The same world, a new process: every module rebuilt from the same directories. */
  async restart() {
    await this.window.idle();
    await this._closeServer();
    await assemble(this);
    this.radio = this.engine.state.modelId;
  },

  async _closeServer() {
    try {
      if (this.server && this.server.server) {
        if (typeof this.server.server.closeAllConnections === 'function') this.server.server.closeAllConnections();
        await this.server.close();
      }
    } catch (_e) { /* not started */ }
  },

  async dispose() {
    try { await this.window.idle(); } catch (_e) { /* gone */ }
    await this._closeServer();
    await this.remoteServer.close();
    setActiveSherpa(null);
    fs.rmSync(this.base, { recursive: true, force: true });
  },
};

module.exports = {
  createHarness,
  REGISTRY, REMOTE_ID, SENTINEL, LOG, engineOf, clone, tick,
};
