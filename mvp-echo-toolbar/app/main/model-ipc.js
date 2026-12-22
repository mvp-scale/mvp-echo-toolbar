/**
 * Main-process side of the model picker (plan sections 4 and 5).
 *
 * main-simple.js builds one of these and calls `register(ipcMain)`; everything a
 * model channel does lives here so the entry point stays thin and a later wave
 * can add handlers without touching it.
 *
 * Channels (all answer `{success, data, error, code?}`; inputs are validated and
 * unknown ids or variants are refused):
 *   model:catalog                      registry rows + install records + installer + selection + remote list
 *   model:install  (modelId, variant?, {wait, force}?)   starts (or queues) an install; answers at once.
 *                                      `force: true` re-downloads every file (Re-download), never deleting the working one first
 *   model:cancel   (modelId, variant?)
 *   model:remove   (modelId, variant?)
 * Pushed to every window (see `broadcast`):
 *   model:catalog-changed   {modelId, variant, state, code?}
 *   model:install-progress  {modelId, variant, file, loaded, total, pct}
 * `model:ensure` (variant, modelId) answers `{success, spec, urls, filenames}` (the old
 * urls/filenames kept) or `{success: false, error, code?}`; main-simple.js registers it
 * and calls `ensure` below.
 *
 * Rules this module keeps:
 *   - The launch check only MARKS the catalog (damaged / missing). It never changes
 *     the selection, never downloads and never deletes.
 *   - `ensure` and the prefetch make no network call when the files are on disk.
 *   - Install is a separate action from selecting: nothing here calls switchModel.
 */

const { engineForModel } = require('../stt/engine-state');
const { createInstaller, installsFor } = require('./model-installer');
const modelInstalls = require('./model-installs');
const store = require('./model-store');
const { withDeadline, DEADLINES, ensureFailure } = require('../stt/deadlines');

const CATALOG_CHANGED = 'model:catalog-changed';
const INSTALL_PROGRESS = 'model:install-progress';
const MAX_ID_LENGTH = 200;
/** Quantisation names the renderer probes for; a row that lacks one answers with its default variant. */
const QUANT_NAMES = ['fp16', 'fp32', 'int8'];

/** The models folder as the log and the details show it: never an absolute user path. */
const DISPLAY_ROOT = '%LOCALAPPDATA%\\mvp-echo-toolbar\\models';

const ok = (data) => ({ success: true, data });
const fail = (error, code) => ({ success: false, error, ...(code ? { code } : {}) });
const errText = (e) => (e && e.message) || String(e);
const keyOf = (modelId, variant) => `${modelId}/${variant}`;

/** The default variant of a row, else its first; null when it has none. */
function primaryVariant(row) {
  if (row && row.defaultVariant && row.variants && row.variants[row.defaultVariant]) return row.defaultVariant;
  const names = row && row.variants ? Object.keys(row.variants) : [];
  return names.length ? names[0] : null;
}

/** The registry's one legacy-named WebGPU row: the model whose files predate install records. */
function legacyRow(registry) {
  return registry.list().find((r) => r.engine === 'webgpu' && r.legacyNames && !r.bundled) || null;
}

function sumBytes(files) {
  let total = 0;
  let known = true;
  for (const f of files) {
    if (typeof f.bytes === 'number') total += f.bytes; else known = false;
  }
  return { total, known };
}

/** The folder a row's files live in, in the form the app log shows (relative to %LOCALAPPDATA%). */
function displayDir(row) {
  if (row.bundled) return 'bundled with the app';
  return row.engine === 'local' && row.storeKey ? `${DISPLAY_ROOT}\\cpu\\${row.storeKey}` : DISPLAY_ROOT;
}

/** Where the files come from, in words: no URL, no secret. */
function sourceNote(row, source) {
  if (source.kind === 'huggingface') return `${row.upstream.repo}@${String(row.upstream.revision).slice(0, 7)}`;
  if (source.kind === 'mirror') return row.mirror?.tag ? `release ${row.mirror.tag}` : 'custom base';
  return source.reason || null;
}

/**
 * @param {object} deps
 * @param {string}   deps.root           models directory
 * @param {object}   [deps.registry]     default: the shipped registry
 * @param {object}   deps.engine         EngineManager (or a stand-in): `state`, `reportDownloadProgress`,
 *                                       optional `remoteAdapter.listModels`, `processAudio`
 * @param {Function} deps.fetchImpl      net.fetch in production
 * @param {Function} [deps.broadcast]    (channel, payload) to every open window
 * @param {Function} [deps.startServer]  () => Promise<{port}>: the loopback server
 * @param {Function} [deps.urlFor]       store name -> URL the renderer may fetch
 * @param {Function} [deps.isQuitting]
 * @param {Function} [deps.log]
 * @param {object}   [deps.installerOverrides] passed to createInstaller (tests)
 * @param {object}   [deps.installsMod]  default: ./model-installs
 * @param {Function} [deps.mayInstall]   (modelId) => boolean: true while the selection controller is loading that model
 */
function createModelIpc(deps) {
  const {
    root,
    registry = require('../stt/model-registry'),
    engine,
    fetchImpl,
    broadcast = () => {},
    startServer = async () => ({ port: 0 }),
    urlFor = (name) => name,
    isQuitting = () => false,
    log = () => {},
    installerOverrides = {},
    installsMod = modelInstalls,
    /** (modelId) => true while the user's own selection of this model is loading it: `ensure` may then fetch a variant it was never asked to install. */
    mayInstall: mayInstallDep = () => false,
    /** How long a background server-list refresh may take before the picker is told 'unreachable'. */
    remoteRefreshMs = 3000,
    /** A server answer older than this is asked for again on the next catalog request. */
    remoteStaleMs = 30_000,
  } = deps;
  let mayInstall = mayInstallDep;
  if (!root) throw new Error('createModelIpc: root is required');
  if (!engine) throw new Error('createModelIpc: engine is required');

  const installs = installsFor(root, installsMod);
  const state = () => (engine && engine.state) || null;
  /** The model that must not be removed: the one selection, which serves Recorded and Live. */
  const inUseIds = () => {
    const s = state();
    return new Set(s && s.modelId ? [s.modelId] : []);
  };

  /** key -> {code, missing[], wrongSize[]} from the launch check or a verify. Marks only; nothing acts on them. */
  const marks = new Map();
  /** key -> last progress, so the catalog can show "Downloading 47%". */
  const progress = new Map();
  /** key -> promise of an `ensure` / prefetch that is moving bytes. */
  const ensuring = new Map();
  /** key -> last failed `ensure`/prefetch message, for the catalog. */
  const lastEnsureError = new Map();
  /** The quantisation the renderer last asked `ensure` for (what this GPU can run); null until it asks. */
  let quantHint = null;
  /** The selection controller (set once it exists): the catalog shows its jobs. */
  let selection = null;
  /** Listeners of download progress (the controller turns it into a job percentage). */
  const progressListeners = new Set();

  const push = (channel, payload) => {
    try { broadcast(channel, payload); } catch (_e) { /* a window going away must not break a download */ }
  };

  const installer = createInstaller({
    root,
    registry,
    installs,
    fetchImpl,
    isSelected: (modelId) => inUseIds().has(modelId),
    onProgress: (p) => {
      progress.set(keyOf(p.modelId, p.variant), p);
      push(INSTALL_PROGRESS, p);
      tellProgress(p);
    },
    onChanged: (c) => {
      const key = keyOf(c.modelId, c.variant);
      if (c.state === 'installed' || c.state === 'removed') { marks.delete(key); marks.delete(`${c.modelId}/*`); }
      if (c.state !== 'installing') progress.delete(key);
      push(CATALOG_CHANGED, c);
    },
    log,
    ...installerOverrides,
  });

  function tellProgress(p) {
    for (const fn of progressListeners) {
      try { fn(p); } catch (_e) { /* a listener must not break a download */ }
    }
  }

  const records = () => {
    try { return installs.all() || {}; } catch (_e) { return {}; }
  };

  // ── Validation ──

  /** `{row, variant}` or a structured refusal. */
  function target(modelId, variant) {
    if (typeof modelId !== 'string' || !modelId || modelId.length > MAX_ID_LENGTH) return { error: fail('a model id is required', 'BAD_INPUT') };
    const row = registry.get(modelId);
    if (!row) return { error: fail(`unknown model: ${modelId}`, 'UNKNOWN_MODEL') };
    let v = variant;
    if (v === undefined || v === null) v = primaryVariant(row);
    if (typeof v !== 'string' || !v) return { error: fail(`${modelId} has no installable variant`, 'UNKNOWN_VARIANT') };
    if (!Object.hasOwn(row.variants || {}, v)) return { error: fail(`${modelId} has no variant ${v}`, 'UNKNOWN_VARIANT') };
    return { row, variant: v };
  }

  // ── Catalog ──

  /** Chip state of one variant. */
  function variantView(row, variant, recs) {
    const key = keyOf(row.id, variant);
    // A bundled row has no store names (and no storeKey): its files ship in the app.
    const manifest = row.bundled ? [] : (store.manifestFromRow(row)[variant] || []);
    const bytes = sumBytes(manifest);
    const view = {
      variant, state: 'not-installed', pct: null, error: null, partial: false, missing: false,
      sizes: { downloadBytes: bytes.known ? bytes.total : null, diskBytes: 0 },
    };
    if (['unavailable', 'retired'].includes(row.status)) return { ...view, state: 'unavailable' };
    if (row.bundled) return { ...view, state: 'installed' };

    const live = installer.stateOf(row.id, variant);
    const ens = ensuring.has(key);
    if (live.state === 'queued') return { ...view, state: 'queued', position: live.position };
    if (live.state === 'installing' || ens) {
      const p = progress.get(key);
      return { ...view, state: 'downloading', pct: p ? p.pct : 0 };
    }
    const rec = recs[key];
    if (rec) {
      const mark = marks.get(key);
      const bad = rec.damaged || mark?.code === 'damaged';
      return {
        ...view,
        state: bad ? 'damaged' : 'installed',
        sizes: { downloadBytes: view.sizes.downloadBytes, diskBytes: (rec.files || []).reduce((n, f) => n + (f.bytes || 0), 0) },
        // A failed re-download leaves the model intact: the reason rides along, the state does not change.
        ...(live.state === 'failed' ? { error: live.error || null } : {}),
        lastUsedAt: rec.lastUsedAt || null,
        adopted: Boolean(rec.adopted),
        verifiedAt: rec.verifiedAt || null,
      };
    }
    if (live.state === 'failed' || live.state === 'partial' || live.state === 'cancelled') {
      return { ...view, error: live.error || null, partial: live.state === 'partial', failed: live.state !== 'cancelled' };
    }
    if (lastEnsureError.has(key)) return { ...view, error: lastEnsureError.get(key), failed: true };
    if (marks.get(`${row.id}/*`)?.code === 'not-installed') return { ...view, missing: true };
    return view;
  }

  function actionsFor(row, view, selected) {
    if (view.state === 'unavailable') return [];
    const out = [];
    const installable = !row.bundled && ['ready', 'unproven'].includes(row.status);
    switch (view.state) {
      case 'queued':
      case 'downloading':
        out.push('cancel');
        break;
      case 'installed':
        if (!selected) out.push('use');
        if (!row.bundled && !selected) out.push('redownload', 'remove');
        break;
      case 'damaged':
        out.push('repair');
        if (!selected) out.push('remove');
        break;
      default: // not-installed
        if (row.bundled) { if (!selected) out.push('use'); break; }
        if (installable) out.push(view.failed || view.partial ? 'retry' : 'install');
        if (view.partial && !selected) out.push('remove');
    }
    return out;
  }

  function entryFor(row, recs, selected) {
    const names = Object.keys(row.variants || {});
    const views = names.map((v) => variantView(row, v, recs));
    // The variant the card speaks for: one in progress, else an installed one, else the default.
    const def = primaryVariant(row);
    const ordered = def ? [def, ...names.filter((n) => n !== def)] : names;
    const pick = ordered.map((n) => views.find((x) => x.variant === n)).find((x) => x && ['downloading', 'queued'].includes(x.state))
      || ordered.map((n) => views.find((x) => x.variant === n)).find((x) => x && ['installed', 'damaged'].includes(x.state))
      || (def ? views.find((x) => x.variant === def) : null);

    let view = pick;
    if (!view) {
      view = { variant: null, state: row.bundled ? 'installed' : (['unavailable', 'retired'].includes(row.status) ? 'unavailable' : 'not-installed'), pct: null, error: null, partial: false, missing: false, sizes: { downloadBytes: null, diskBytes: 0 } };
    }
    if (row.bundled) view = { ...view, state: 'installed', sizes: { downloadBytes: 0, diskBytes: view.sizes.diskBytes } };

    const licence = row.licence || null;
    const loader = (registry.LOADERS || {})[row.loader] || null;
    // Where the files come from: mirror | huggingface | none (not downloadable yet).
    const source = row.bundled ? { kind: 'none', reason: null } : store.sourceFor(row);
    const isSelected = Boolean(selected && selected.modelId === row.id);
    const inUse = inUseIds().has(row.id);
    const details = detailsFor(row, view, source, view.variant ? recs[keyOf(row.id, view.variant)] : null);
    return {
      id: row.id,
      group: row.engine,
      label: row.label,
      short: row.short,
      details,
      publisher: row.publisher,
      languages: row.languages,
      version: row.version,
      status: row.status,
      statusReason: row.statusReason || null,
      shortReason: row.shortReason || null,
      unproven: row.status === 'unproven',
      bundled: row.bundled === true,
      selected: isSelected,
      variant: view.variant,
      // installed | not-installed | queued | downloading | damaged | unavailable, plus
      // partial | failed | missing for a not-installed model that has one of those facts.
      state: view.partial ? 'partial' : view.failed ? 'failed' : view.missing ? 'missing' : view.state,
      pct: view.pct,
      progress: view.pct === null ? null : { pct: view.pct },
      position: view.position ?? null,
      error: view.error,
      partial: Boolean(view.partial),
      missing: Boolean(view.missing),
      sizes: view.sizes,
      lastUsedAt: view.lastUsedAt || null,
      variants: views.map((x) => ({ variant: x.variant, state: x.state, pct: x.pct, sizes: x.sizes })),
      licence: licence ? {
        spdx: licence.spdx, attribution: licence.attribution, url: licence.url, notice: licence.notice,
        line: `${licence.spdx} · ${licence.attribution}`,
      } : null,
      requires: row.requires || null,
      loader: row.loader,
      source: source.kind,
      sourceNote: source.reason || null,
      loaderAvailable: loader ? loader.runtime !== false : false,
      measured: row.measured || null,
      ratings: row.ratings || null,
      hiddenByDefault: row.hiddenByDefault === true,
      actions: actionsFor(row, view, inUse),
    };
  }

  /**
   * Everything the app log (and the Debug button) says about a model. Display
   * facts only: no secret, no user name (the folder is the %LOCALAPPDATA% form).
   */
  function detailsFor(row, view, source, rec) {
    const fileBytes = row.bundled
      ? sumBytes(Object.values(row.variants || {})[0]?.files || [])
      : null;
    const licence = row.licence || null;
    return {
      source: row.bundled ? 'bundled' : source.kind,
      sourceNote: row.bundled ? null : sourceNote(row, source),
      sizeBytes: row.bundled ? (fileBytes.known ? fileBytes.total : null) : view.sizes.downloadBytes,
      sizeOnDisk: row.bundled ? (fileBytes.known ? fileBytes.total : null) : view.sizes.diskBytes,
      dir: displayDir(row),
      version: row.version ?? null,
      installedAt: (rec && rec.installedAt) || null,
      licence: licence ? `${licence.spdx} · ${licence.attribution}` : null,
      requires: row.requires || null,
      status: row.status,
      statusReason: row.statusReason || null,
    };
  }

  /** One log line for a select / install / remove event: ids, byte counts, relative paths. */
  function detailLine(event, row, variant, extra = '') {
    try {
      const recs = records();
      const source = row.bundled ? { kind: 'none', reason: null } : store.sourceFor(row);
      const v = variant || primaryVariant(row);
      const view = v ? variantView(row, v, recs) : { sizes: { downloadBytes: null, diskBytes: 0 } };
      const d = detailsFor(row, view, source, v ? recs[keyOf(row.id, v)] : null);
      const note = d.sourceNote ? ` (${d.sourceNote})` : '';
      log(`Model ${event}: id=${row.id}${v ? ` variant=${v}` : ''} source=${d.source}${note} size=${d.sizeBytes ?? 'unknown'} `
        + `onDisk=${d.sizeOnDisk} dir=${d.dir} version=${d.version} installed=${d.installedAt || 'never'} `
        + `licence=${(row.licence && row.licence.spdx) || 'unknown'} status=${d.status}${extra ? ` ${extra}` : ''}`);
    } catch (e) {
      log(`Model ${event}: id=${row && row.id} (could not describe: ${errText(e)})`);
    }
  }

  // ── The server list: a cache, refreshed in the background ──
  //
  // `listModels()` is a network call with a 15 s deadline. The picker must never
  // wait for it: catalog() answers at once from the last list that arrived, and
  // a refresh runs behind it, pushing CATALOG_CHANGED when the answer differs.

  /** What the picker last knew about the server: `list` is the last SUCCESSFUL answer. */
  const remote = { key: null, list: null, status: 'checking', at: 0, refreshing: null };
  const remoteConfigured = () => Boolean(engine.remoteAdapter && engine.remoteAdapter.endpointUrl);
  /** What the cached answer belongs to. The key counts: without it the server lists nothing. In memory only. */
  const remoteKey = () => {
    const a = engine.remoteAdapter;
    return a && a.endpointUrl ? `${a.endpointUrl}\n${a.apiKey || ''}` : '';
  };
  const remoteSignature = () => JSON.stringify([remote.status, (remote.list || []).map((m) => m && m.id)]);

  /** Settle the cache with one answer (a late success from a slow server counts too). */
  function applyRemote(key, result) {
    if (key !== remote.key) return;   // the endpoint changed while we waited
    const before = remoteSignature();
    if (result.ok && result.list.length) { remote.list = result.list; remote.status = 'ready'; }
    else remote.status = remoteConfigured() ? 'unreachable' : 'none';
    if (remoteSignature() !== before) push(CATALOG_CHANGED, { modelId: null, variant: null, state: 'remote' });
    followServer();
  }

  /** A server with one model answers with it whatever is asked for, so the selected name follows it. */
  function followServer() {
    const st = state();
    if (remote.status !== 'ready' || remote.list.length !== 1 || !st || st.engine !== 'remote' || !selection) return;
    const { id } = remote.list[0];
    if (id === st.modelId || engineForModel(id) !== 'remote' || selection.snapshot().pending) return;
    log(`Model select: the server now runs ${String(id).slice(0, MAX_ID_LENGTH)}`);
    selection.select(id);
  }

  /**
   * Ask the server for its models without blocking anyone: gives up on the
   * answer after `remoteRefreshMs` (the adapter's own call may run on and, if it
   * succeeds late, still updates the cache). One call at a time.
   */
  function refreshRemote() {
    if (remote.refreshing) return remote.refreshing;
    const adapter = engine.remoteAdapter;
    if (!adapter || typeof adapter.listModels !== 'function') return Promise.resolve();
    const key = remoteKey();
    if (key !== remote.key) { remote.key = key; remote.list = null; remote.status = key ? 'checking' : 'none'; }
    remote.at = Date.now();
    const raw = Promise.resolve()
      .then(() => adapter.listModels())
      .then((list) => ({ ok: true, list: Array.isArray(list) ? list : [] }), () => ({ ok: false, list: [] }));
    let timer;
    const gaveUp = new Promise((resolve) => {
      timer = setTimeout(() => resolve({ ok: false, list: [], late: true }), remoteRefreshMs);
      if (timer.unref) timer.unref();
    });
    const settled = raw.then((r) => { clearTimeout(timer); applyRemote(key, r); });
    const first = Promise.race([raw, gaveUp]).then((r) => { if (r.late) applyRemote(key, r); });
    const guard = settled.then(() => {
      if (remote.refreshing === guard) remote.refreshing = null;
      if (remoteKey() !== remote.key) void refreshRemote();   // the address or key changed while we waited
    });
    remote.refreshing = guard;
    return first;
  }

  /** Called by catalog(): start a refresh when there is no good answer yet, the endpoint or key changed, or the answer is stale. */
  function maybeRefreshRemote() {
    if (remote.refreshing) return;
    if (remoteKey() !== remote.key || remote.status !== 'ready' || Date.now() - remote.at > remoteStaleMs) void refreshRemote();
  }

  function remoteEntries(selected) {
    const list = (remote.list || []).slice();
    const reachable = remote.status !== 'unreachable';
    const seen = new Set();
    const out = [];
    for (const m of list) {
      if (!m || typeof m.id !== 'string' || seen.has(m.id)) continue;
      seen.add(m.id);
      const isSelected = Boolean(selected && selected.engine === 'remote' && selected.modelId === m.id);
      out.push({
        id: m.id, group: 'remote', label: m.label || m.id, short: m.label || m.id, publisher: null, languages: null,
        status: 'ready', statusReason: null, unproven: false, bundled: false, selected: isSelected,
        state: 'available', reachable, actions: isSelected ? [] : ['use'],
      });
    }
    // A saved remote choice stays visible even when the server is not answering.
    for (const id of inUseIds()) {
      if (engineForModel(id) !== 'remote' || seen.has(id)) continue;
      out.unshift({
        id, group: 'remote', label: id, short: id, publisher: null, languages: null,
        status: 'ready', statusReason: null, unproven: false, bundled: false,
        selected: Boolean(selected && selected.modelId === id),
        state: 'available', reachable: remote.status === 'checking', actions: [],
      });
    }
    return out;
  }

  /** The whole picker, in one answer. */
  async function catalog() {
    const selectedState = state();
    const selected = selectedState ? { engine: selectedState.engine, modelId: selectedState.modelId } : null;
    const recs = records();
    const rows = registry.list();
    const groups = { local: [], webgpu: [], remote: [] };
    for (const row of rows) {
      if (groups[row.engine]) groups[row.engine].push(entryFor(row, recs, selected));
    }
    maybeRefreshRemote();
    groups.remote = remoteEntries(selected);

    // The most recently used installed model of each engine, for the picker's highlight.
    const lastUsed = { local: null, webgpu: null };
    const best = { local: '', webgpu: '' };
    for (const [key, rec] of Object.entries(recs)) {
      const id = key.slice(0, key.indexOf('/'));
      const row = registry.get(id);
      if (!row || !rec.lastUsedAt || !(row.engine in lastUsed)) continue;
      if (rec.lastUsedAt > best[row.engine]) { best[row.engine] = rec.lastUsedAt; lastUsed[row.engine] = id; }
    }
    const models = [...groups.local, ...groups.webgpu, ...groups.remote];
    // The selection controller's job for each row (the picker's fallback when it missed a push).
    const jobs = selection ? selection.jobs() : {};
    for (const m of models) m.job = jobs[m.id] || null;
    return {
      models, groups, selected, remote: { state: remote.status }, installer: installer.snapshot(), lastUsed, selection: selection ? selection.snapshot() : null };
  }

  // ── What the selection controller asks ──

  /**
   * What a select must install first: `{known, bundled, variant, needsInstall}`.
   * A GPU row follows the quantisation this machine asked for (fp32 on a GPU
   * without shader-f16); with no answer yet, any installed variant will do.
   */
  function installPlan(modelId) {
    const row = registry.get(modelId);
    if (!row) return { known: false, bundled: false, variant: null, needsInstall: false };
    if (row.bundled) return { known: true, bundled: true, variant: primaryVariant(row), needsInstall: false };
    const recs = records();
    const names = Object.keys(row.variants || {});
    const views = names.map((v) => variantView(row, v, recs));
    const hinted = row.engine === 'webgpu' && quantHint && names.includes(quantHint) ? quantHint : null;
    const state = (v) => (views.find((x) => x.variant === v) || {}).state;
    let variant = hinted;
    if (!variant) variant = names.find((v) => ['installed', 'damaged'].includes(state(v))) || primaryVariant(row);
    const needsInstall = !variant || state(variant) !== 'installed';
    return { known: true, bundled: false, variant, needsInstall, state: state(variant) };
  }

  /**
   * The files of an installed variant are all there at their recorded size, and
   * (once, for a record whose files were never hashed) match their sha256.
   * @returns {Promise<{ok: boolean, code?: string, reason?: string}>}
   */
  async function verifyFiles(modelId, variant) {
    const row = registry.get(modelId);
    if (!row || row.bundled) return { ok: true };
    const rec = await installs.get(keyOf(modelId, variant));
    if (!rec) return { ok: false, code: 'not-installed', reason: 'The model has no install record.' };
    const r = modelInstalls.launchCheck(rec, root);
    if (!r.ok) {
      marks.set(keyOf(modelId, variant), { code: r.code, missing: r.missing, wrongSize: r.wrongSize });
      return { ok: false, code: r.code, reason: `${r.missing.length + r.wrongSize.length} model file(s) missing or the wrong size.` };
    }
    if (!rec.verifiedAt && (rec.files || []).some((f) => f.sha256)) {
      const v = await installer.verify(modelId, variant);
      if (v.success && v.ok === false) {
        marks.set(keyOf(modelId, variant), { code: 'damaged', missing: [], wrongSize: v.damaged });
        return { ok: false, code: 'damaged', reason: `${v.damaged.length} model file(s) failed their checksum.` };
      }
    }
    marks.delete(keyOf(modelId, variant));
    return { ok: true };
  }

  // ── Actions ──

  async function install(modelId, variant, opts = {}) {
    const t = target(modelId, variant);
    if (t.error) return t.error;
    if (isQuitting()) return fail('app is quitting', 'QUITTING');
    const key = keyOf(t.row.id, t.variant);
    lastEnsureError.delete(key);
    // An ensure/prefetch writing the same files must finish first (one writer per file).
    const writing = ensuring.get(key);
    if (writing) await writing.catch(() => {});
    const force = Boolean(opts && opts.force === true);
    const done = installer.install(t.row.id, t.variant, { force });
    done.then((r) => {
      if (r && r.success) detailLine(force ? 'redownload' : 'install', t.row, t.variant);
      else if (r) log(`Model ${force ? 'redownload' : 'install'} failed: id=${t.row.id} variant=${t.variant} code=${r.code || 'unknown'}${r.cancelled ? ' (cancelled)' : ''}`);
    }, () => {});
    if (opts && opts.wait === true) {
      const r = await done;
      return r.success ? ok(r) : { ...fail(r.error, r.code), data: r };
    }
    // Refusals (unknown, unavailable, bundled) settle at once; report them now.
    const st = installer.stateOf(t.row.id, t.variant).state;
    if (st === 'idle') {
      const r = await done;
      if (!r.success) return { ...fail(r.error, r.code), data: r };
      return ok(r);
    }
    return ok({ modelId: t.row.id, variant: t.variant, state: st === 'installing' ? 'installing' : st });
  }

  function cancel(modelId, variant) {
    const t = target(modelId, variant);
    if (t.error) return t.error;
    const r = installer.cancel(t.row.id, t.variant);
    return r.success ? ok({ modelId: t.row.id, variant: t.variant, state: r.state }) : fail(r.error || 'not installing', 'NOT_INSTALLING');
  }

  async function remove(modelId, variant) {
    const t = target(modelId, variant);
    if (t.error) return t.error;
    const r = await installer.remove(t.row.id, t.variant);
    if (!r.success) return fail(r.error, r.code);
    marks.delete(keyOf(t.row.id, t.variant));
    lastEnsureError.delete(keyOf(t.row.id, t.variant));
    log(`Model remove: id=${t.row.id} variant=${t.variant} files=${r.removed.length} freed=${r.freedBytes} dir=${displayDir(t.row)}`);
    return ok(r);
  }

  // ── Launch ──

  /** Adopt legacy v2 files into install records. Never moves, rewrites or fetches. */
  function adopt() {
    try {
      const r = installsMod.adoptLegacy(root, registry);
      if (r.adopted.length) log(`ModelStore: adopted ${r.adopted.length} existing model variant(s)`);
      if (!r.success) log(`ModelStore: adoption skipped (${r.error})`);
      return r;
    } catch (e) {
      log(`ModelStore: adoption failed (not fatal): ${errText(e)}`);
      return { success: false, adopted: [], skipped: [], error: errText(e) };
    }
  }

  /**
   * Stat-only check of the SELECTED model's records. It marks the catalog (damaged,
   * or missing when there is no record at all) and does nothing else: no download,
   * no delete, no change of selection.
   */
  function launchCheck() {
    const s = state();
    const row = s && registry.get(s.modelId);
    if (!row || row.bundled || !['local', 'webgpu'].includes(row.engine)) return { checked: false };
    const recs = records();
    const mine = Object.entries(recs).filter(([k]) => k.startsWith(`${row.id}/`));
    if (!mine.length) {
      marks.set(`${row.id}/*`, { code: 'not-installed', missing: [], wrongSize: [] });
      log(`ModelCheck: the selected model has no install record (marked missing; nothing downloaded)`);
      push(CATALOG_CHANGED, { modelId: row.id, variant: null, state: 'missing' });
      return { checked: true, modelId: row.id, ok: false, code: 'not-installed' };
    }
    let allOk = true;
    for (const [key, rec] of mine) {
      const r = modelInstalls.launchCheck(rec, root);
      if (r.ok) { marks.delete(key); continue; }
      allOk = false;
      marks.set(key, { code: r.code, missing: r.missing, wrongSize: r.wrongSize });
      log(`ModelCheck: ${key} is damaged (missing ${r.missing.length}, wrong size ${r.wrongSize.length}); marked, nothing changed`);
      push(CATALOG_CHANGED, { modelId: row.id, variant: key.slice(row.id.length + 1), state: 'damaged' });
    }
    return { checked: true, modelId: row.id, ok: allOk };
  }

  /** A successful load: record when each model was last used. */
  function touchLoaded(modelId, variant) {
    try {
      const row = registry.get(modelId);
      if (!row || row.bundled) return { touched: false };
      const v = variant || primaryVariant(row);
      if (!v) return { touched: false };
      return installsMod.touchLastUsed(root, modelId, v);
    } catch (_e) {
      return { touched: false };
    }
  }

  /**
   * Log one detail line each time the user's selection changes (the engine's one
   * writer is `switchModel`). The line is written after the switch succeeded, so a
   * refused click logs nothing here.
   */
  function watchSelection() {
    if (!engine || typeof engine.switchModel !== 'function' || engine.__modelIpcSelectWatching) return;
    engine.__modelIpcSelectWatching = true;
    const original = engine.switchModel.bind(engine);
    engine.switchModel = async (...args) => {
      const result = await original(...args);
      try {
        if (result && result.success !== false) {
          const id = args[0];
          const row = typeof id === 'string' ? registry.get(id) : null;
          if (row) detailLine('select', row, null);
          else log(`Model select: id=${String(id).slice(0, MAX_ID_LENGTH)} (server model)`);
        }
      } catch (_e) { /* logging must never fail a switch */ }
      return result;
    };
  }

  /**
   * The CPU engine has no "loaded" event of its own: a sidecar run IS the load.
   * Touch lastUsedAt after a successful transcription when the CPU model changed.
   * (Hook for a later wave: engine-manager can call touchLoaded directly.)
   */
  function watchLocalUse() {
    watchSelection();
    if (!engine || typeof engine.processAudio !== 'function' || engine.__modelIpcWatching) return;
    engine.__modelIpcWatching = true;
    let lastTouched = null;
    // Recorded dictation on a CPU model sends PCM, so both doors count.
    for (const name of ['processAudio', 'processPcm']) {
      if (typeof engine[name] !== 'function') continue;
      const original = engine[name].bind(engine);
      engine[name] = async (...args) => {
        const result = await original(...args);
        try {
          const id = (args[1] && args[1].model) || (state() && state().modelId);
          if (result && result.success && id && engineForModel(id) === 'local' && id !== lastTouched) {
            lastTouched = id;
            touchLoaded(id);
          }
        } catch (_e) { /* bookkeeping must never fail a dictation */ }
        return result;
      };
    }
  }

  /**
   * The renderer loaded `loaded.variant`. Touch lastUsedAt and, only when the
   * files came from this store, drop THIS model's other variants (never one a
   * record of another model lists, never while something is downloading).
   */
  async function modelLoaded(loaded, { prune = true } = {}) {
    const s = state();
    const legacy = legacyRow(registry);
    const modelId = (loaded && loaded.modelId)
      || (s && s.engine === 'webgpu' ? s.modelId : (legacy ? legacy.id : null));
    if (!modelId || !loaded || typeof loaded.variant !== 'string') return { success: true };
    touchLoaded(modelId, loaded.variant);
    if (loaded.source !== 'disk' || !prune || ensuring.size > 0) return { success: true };
    try {
      const r = await installer.pruneAfterLoad(modelId, loaded.variant);
      if (r.removed && r.removed.length) log(`ModelStore: ${loaded.variant} loaded - removed superseded files: ${r.removed.join(', ')}`);
    } catch (e) {
      log(`ModelStore: prune failed (not fatal): ${errText(e)}`);
    }
    return { success: true };
  }

  // ── Ensure and prefetch: the only paths that bring a GPU model's files into place for a load ──

  /** Write a record for files that are now complete, if none exists. Filesystem only. */
  async function recordIfMissing(row, variant, manifest) {
    const key = keyOf(row.id, variant);
    try {
      marks.delete(`${row.id}/*`);
      const existing = await installs.get(key);
      if (existing) {
        // An older record may hold a null size: make it exact from the disk now.
        if ((existing.files || []).some((f) => typeof f.bytes !== 'number')) {
          const fixed = existing.files.map((f) => (typeof f.bytes === 'number' ? f : { ...f, bytes: store.sizeOnDisk(root, f.store) }));
          if (fixed.every((f) => typeof f.bytes === 'number')) await installs.set(key, { ...existing, files: fixed });
        }
        return;
      }
      const files = manifest[variant] || [];
      // A file whose size the registry lacks is recorded at the size now on disk.
      const sized = files.map((f) => ({ store: f.name, bytes: f.bytes ?? store.sizeOnDisk(root, f.name), sha256: f.sha256 || null }));
      if (!files.length || sized.some((f) => typeof f.bytes !== 'number')) return;
      await installs.set(key, {
        version: row.version ?? null,
        files: sized,
        installedAt: new Date().toISOString(),
        source: 'ensure',
        verifiedAt: null,
        adopted: false,
        lastUsedAt: null,
      });
      push(CATALOG_CHANGED, { modelId: row.id, variant, state: 'installed' });
    } catch (e) {
      log(`ModelStore: could not write the install record (not fatal): ${errText(e)}`);
    }
  }

  /** Bring `variant` of `row` onto disk (no network when it already is) and build the URL map. */
  async function ensureFiles(row, variant, reportAs) {
    const key = keyOf(row.id, variant);
    const manifest = store.manifestFromRow(row);
    const run = (async () => {
      // An install of the same files in flight is the one writer: wait for it.
      if (['installing', 'queued'].includes(installer.stateOf(row.id, variant).state)) await installer.install(row.id, variant);
      const res = await store.ensureModel(variant, {
        dir: root,
        row,
        urlFor,
        fetchImpl,
        onProgress: ({ file, pct, loaded, total }) => {
          const p = { modelId: row.id, variant, file, loaded, total, pct };
          progress.set(key, p);
          push(INSTALL_PROGRESS, p);
          engine.reportDownloadProgress({ modelId: reportAs, loaded, total, pct });
          tellProgress(p);
        },
      });
      progress.delete(key);
      lastEnsureError.delete(key);
      await recordIfMissing(row, variant, manifest);
      return res;
    })();
    const tracked = run.catch((e) => { lastEnsureError.set(key, errText(e)); progress.delete(key); throw e; });
    ensuring.set(key, tracked.then(() => {}, () => {}));
    try {
      return await tracked;
    } finally {
      ensuring.delete(key);
      push(CATALOG_CHANGED, { modelId: row.id, variant, state: 'settled' });
    }
  }

  /**
   * The load spec for the renderer's worker, from the adapter that owns it. Absent
   * (null) when the engine has no WebGPU adapter to ask: callers then keep the
   * older urls + filenames answer.
   */
  function specFor(row, variant, urls) {
    const adapter = engine && engine.webgpuAdapter;
    if (!adapter || typeof adapter.buildLoadSpec !== 'function') return null;
    // The URLs were just made by the store, one per file key.
    return adapter.buildLoadSpec(row.id, variant, (file) => (file && file.key ? urls[file.key] : undefined));
  }

  /**
   * Why a model cannot be loaded, known before anything is fetched: the row is
   * unavailable or retired, or its loader has no runtime in this build.
   */
  function refusalFor(row, variant) {
    if (['unavailable', 'retired'].includes(row.status)) {
      return { success: false, error: row.statusReason || 'This model is not available in this version.', code: 'model-unavailable' };
    }
    const adapter = engine && engine.webgpuAdapter;
    if (adapter && typeof adapter.buildLoadSpec === 'function') {
      const probe = adapter.buildLoadSpec(row.id, variant, () => 'probe');
      if (probe && probe.ok === false && ['loader-unavailable', 'model-unavailable'].includes(probe.code)) {
        return { success: false, error: probe.error, code: probe.code };
      }
    }
    return null;
  }

  /** The code a failed ensure carries: damaged files, else files that are not there. */
  function ensureFailureCode(row, variant) {
    const mark = marks.get(keyOf(row.id, variant));
    return mark && mark.code === 'damaged' ? 'damaged' : 'not-installed';
  }

  /**
   * `model:ensure`: files from the registry row (no row id = the legacy v2 model,
   * as before), served from the loopback server. Answers
   * `{success: true, spec, urls, filenames}` (`spec` is what the worker loads from;
   * `urls`/`filenames` are the older answer, kept) or `{success: false, error, code?}`
   * with `code` one of loader-unavailable, model-unavailable, not-installed, damaged.
   * A timeout is `transient` instead and carries no code.
   */
  async function ensure(variant, modelId) {
    if (isQuitting()) return { success: false, error: 'app is quitting', transient: true };
    let row = null;
    try {
      row = modelId === undefined || modelId === null ? legacyRow(registry) : registry.get(modelId);
      if (!row || row.engine !== 'webgpu') return { success: false, error: `unknown model: ${modelId}`, code: 'model-unavailable' };
      // A row that cannot run says so first: a stub row has no variants to name.
      const refused = refusalFor(row, variant);
      if (refused) return refused;
      // A row that does not publish the quantisation the renderer probed (fp32-only
      // rows on a shader-f16 GPU) answers with its own default, and says which.
      let v = variant;
      // What the renderer asks for is what this GPU can run: remembered so the
      // next select installs that variant up front.
      if (typeof v === 'string' && QUANT_NAMES.includes(v)) quantHint = v;
      if (typeof v === 'string' && QUANT_NAMES.includes(v) && !Object.hasOwn(row.variants || {}, v) && primaryVariant(row)) {
        v = primaryVariant(row);
      }
      if (typeof v !== 'string' || !Object.hasOwn(row.variants || {}, v)) {
        return { success: false, error: `unknown model variant: ${variant}`, code: 'model-unavailable' };
      }
      const manifest = store.manifestFromRow(row);
      // The user is selecting this model right now: that is the consent to fetch
      // the variant this GPU needs (fp32 without shader-f16), not only the default.
      const consent = Boolean(mayInstall(row.id));
      let fellBackFrom = null;
      if (!consent && !row.legacyNames && !store.isComplete(v, root, manifest)) {
        // Not selected, and the requested variant is not on disk. Another variant
        // the user installed is better than "not installed": load that and say so.
        const alt = Object.keys(manifest).find((n) => n !== v && store.isComplete(n, root, manifest) && records()[keyOf(row.id, n)]);
        if (alt) {
          log(`ModelStore: ${row.id} has no ${v} files; loading the installed ${alt} variant instead`);
          fellBackFrom = v;
          v = alt;
        }
      }
      if (!store.isComplete(v, root, manifest)) {
        // Something has to be fetched. A row with no source cannot be (never the v2 release).
        const source = store.sourceFor(row);
        if (source.kind === 'none') {
          return { success: false, error: `${row.label || row.id}: ${source.reason}`, code: 'not-installed' };
        }
        // A model the user never installed is not fetched behind their back: that is the
        // Install button's job. The legacy model self-heals as it always did; a model with
        // a record is repaired; an install already in flight is waited for.
        const key = keyOf(row.id, v);
        const installing = ['installing', 'queued'].includes(installer.stateOf(row.id, v).state);
        if (!row.legacyNames && !installing && !consent && !records()[key]) {
          return { success: false, error: `${row.label || row.id} is not installed. Install it from Settings.`, code: 'not-installed' };
        }
      }
      // Started here rather than at app-ready so a user who never selects the GPU
      // engine never has a listening socket at all. start() is idempotent.
      const addr = await withDeadline(startServer(), DEADLINES.MODEL_SERVER_START_MS, 'model server start');
      if (store.isComplete(v, root, manifest)) log(`ModelStore: ${v} already on disk — no download`);
      else if (consent && !records()[keyOf(row.id, v)]) log(`ModelStore: fetching the ${v} variant of ${row.id}: it is the one this GPU runs`);
      const res = await ensureFiles(row, v, modelId ?? row.id);
      // The port, never the token: the log is pasted into issues.
      log(`ModelStore: serving ${variant} on 127.0.0.1:${addr.port}`);
      const built = specFor(row, v, res.urls);
      if (built && built.ok === false) {
        return { success: false, error: built.error, code: built.code || 'model-unavailable' };
      }
      return {
        success: true,
        variant: v,
        ...(fellBackFrom ? { fellBackFrom } : {}),
        ...(built && built.spec ? { spec: built.spec } : {}),
        urls: res.urls,
        filenames: res.filenames,
      };
    } catch (err) {
      log('ModelStore: ensure failed:', err);
      const failure = ensureFailure(err);
      // A timeout is retried by the renderer as it is; any other failure says why.
      return failure.transient || !row ? failure : { ...failure, code: ensureFailureCode(row, variant) };
    }
  }

  let prefetchStarted = false;

  /**
   * Fetch the selected GPU model's files in the background, visibly. Only when the
   * user's engine IS the GPU, only for the variant the renderer says it will run
   * (fp16), and only when files are missing. A model that was installed through
   * the picker and has lost files is repaired here; one that was never installed
   * is not fetched (the user's bandwidth, not our guess).
   * @returns {Promise<void>|undefined} resolves when the prefetch is over
   */
  function prefetch(rendererBackend, { noModelStore = false } = {}) {
    const s = state();
    if (!s || s.engine !== 'webgpu' || isQuitting()) return undefined;
    if (noModelStore) return undefined;
    if (rendererBackend?.backend !== 'webgpu-hybrid' || rendererBackend.encoderQuant !== 'fp16') return undefined;
    if (prefetchStarted) return undefined;
    prefetchStarted = true;
    const row = registry.get(s.modelId);
    const variant = rendererBackend.encoderQuant;
    if (!row || row.engine !== 'webgpu' || !row.variants || !row.variants[variant]) return undefined;
    if (store.isComplete(variant, root, store.manifestFromRow(row))) return undefined; // nothing to do, stay quiet
    if (!row.legacyNames && !records()[keyOf(row.id, variant)]) {
      log('ModelStore: the selected model is not installed; not fetching it (install it from Settings)');
      return undefined;
    }
    log('ModelStore: prefetching the GPU model in the background');
    // Fire and forget. ensureModel is single-flight, so a user selecting GPU
    // mid-prefetch joins this download rather than starting a second one.
    return withDeadline(startServer(), DEADLINES.MODEL_SERVER_START_MS, 'model server start')
      .then(() => !isQuitting() && ensureFiles(row, variant, s.modelId))
      .then(() => log('ModelStore: prefetch complete'))
      .catch((err) => {
        log('ModelStore: prefetch failed (not fatal):', err.message);
        // Without this the record kept saying 'downloading 47%' (EN-05).
        if (typeof engine.noteDownloadFailed === 'function') engine.noteDownloadFailed({ modelId: s.modelId, message: err.message });
      });
  }

  /** Register the `model:*` channels. `ipcMain` must be Electron's (or a stand-in with `handle`). */
  function register(ipcMain) {
    ipcMain.handle('model:catalog', async () => {
      try { return ok(await catalog()); } catch (e) { return fail(errText(e), 'CATALOG_FAILED'); }
    });
    ipcMain.handle('model:install', async (_e, modelId, variant, opts) => safely(() => install(modelId, variant, opts)));
    ipcMain.handle('model:cancel', async (_e, modelId, variant) => safely(() => cancel(modelId, variant)));
    ipcMain.handle('model:remove', async (_e, modelId, variant) => safely(() => remove(modelId, variant)));
  }

  async function safely(fn) {
    try { return await fn(); } catch (e) { return fail(errText(e), 'INTERNAL'); }
  }

  return {
    register, catalog, refreshRemote, install, cancel, remove,
    adopt, launchCheck, touchLoaded, watchLocalUse, watchSelection, detailLine, modelLoaded, ensure, prefetch,
    installer, marks,
    installPlan, verifyFiles,
    setSelection: (sel) => { selection = sel; },
    setMayInstall: (fn) => { mayInstall = typeof fn === 'function' ? fn : () => false; },
    onInstallProgress: (fn) => { progressListeners.add(fn); return () => progressListeners.delete(fn); },
    quantHint: () => quantHint,
  };
}

module.exports = { createModelIpc, CATALOG_CHANGED, INSTALL_PROGRESS, primaryVariant, legacyRow };
