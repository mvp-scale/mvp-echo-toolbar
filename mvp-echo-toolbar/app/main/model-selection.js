/**
 * The model selection controller: the ONLY writer of "which model is active".
 *
 * One click is one main-process job, `model:select(id)`:
 *
 *   idle -> downloading (pct) -> verifying -> loading -> ready | failed
 *
 *   downloading  the existing installer (skipped when the files are on disk)
 *   verifying    launch check (+ sha256 once, for a record never hashed)
 *   loading      the LOAD PROOF: CPU = a real run of the loader on a second of
 *                silence; GPU = `webgpu:load {modelId, jobId}` to the capture
 *                window, waiting for its ready / failed report; server = the
 *                endpoint answers and accepts the model
 *   ready        only now is the model committed (record + file on disk)
 *
 * A model that fails any phase never becomes active: the previous one keeps (or,
 * for a GPU model the window had to unload, gets back) the selection, and the
 * job says `failed` with a short reason. A newer select supersedes an older job;
 * a late reply from the abandoned one changes nothing. Until the first
 * successful dictation on a newly committed CPU/GPU model ("probation") a model
 * failure reverts to the previous model; after one success the user's choice
 * stands.
 *
 * Channels: `model:select` (id) -> `{accepted, jobId}` | `{accepted: false, code, reason}`;
 * `model:get-selection` -> the current snapshot. Pushed: `model:selection`
 * `{rev, active: {modelId, engine}, pending: {modelId, jobId} | null, jobs: {[id]: {phase, pct?, reason?, code?, failedPhase?, jobId, at}}}`.
 *
 * Logs: one line per phase with the model id and numbers; failures add the code
 * and a short, URL- and path-free reason. Never dictated text.
 */

const { engineForModel, choicesOf, MODES } = require('../stt/engine-state');
const { resolveRegistry, rowFor, selectability } = require('../stt/registry-handle');

/** The capture window gets this long to load a GPU model (a cold 2.6 GB model is minutes on a slow disk). */
const GPU_LOAD_DEADLINE_MS = 240_000;

/** A dictation that fails with one of these says the MODEL cannot run (not the recording or the plumbing). */
const MODEL_FAILURE_CODES = new Set(['run-failed', 'loader-unavailable', 'model-unavailable', 'not-installed', 'damaged']);

const TERMINAL = new Set(['ready', 'failed']);

/** Text safe for a log line and a row: no URL, no absolute path, one line, short. */
function shortText(value, max = 140) {
  const text = String((value && value.message) || value || '')
    .replace(/\b(?:https?|blob|file):\S+/g, '<url>')
    .replace(/(?:[A-Za-z]:\\|\/)(?:[^\s"'\\/]+[\\/])+[^\s"'\\/]*/g, '<path>')
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > max ? `${text.slice(0, max - 3)}...` : text;
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

/**
 * @param {object} deps
 * @param {object}   deps.engine        EngineManager
 * @param {object}   deps.modelIpc      createModelIpc(...) result
 * @param {object}   [deps.registry]    default: the engine's registry handle
 * @param {Function} [deps.broadcast]   (channel, payload) to every window
 * @param {Function} [deps.getHiddenWindow]  () => the capture BrowserWindow | null
 * @param {Function} [deps.log]
 * @param {number}   [deps.gpuLoadDeadlineMs]
 * @param {number}   [deps.busyRetryMs]  wait before asking again when the window answers 'busy'
 * @param {Function} [deps.now]
 */
function createModelSelection(deps) {
  const {
    engine,
    modelIpc,
    registry,
    broadcast = () => {},
    getHiddenWindow = () => null,
    log = () => {},
    gpuLoadDeadlineMs = GPU_LOAD_DEADLINE_MS,
    busyRetryMs = 2000,
    now = () => Date.now(),
  } = deps;
  if (!engine) throw new Error('createModelSelection: engine is required');
  if (!modelIpc) throw new Error('createModelSelection: modelIpc is required');

  // The same registry the engine uses (undefined = the shipped one).
  const reg = resolveRegistry(registry === undefined ? engine._registryOpt : registry);

  let rev = 0;
  let seq = 0;
  /** The job being worked on (the newest select), or null. */
  let run = null;
  /** modelId -> {phase, pct, reason, code, failedPhase, jobId, at}. Kept after the job ends. */
  const jobs = new Map();
  /** {modelId, at} of the last GPU swap a press asked for; `activating` while it is being committed. */
  let swap = null;
  let activating = false;
  /** {modelId, previousId, mode} while the newest commit has not yet had a good dictation. */
  let probation = null;
  /** The GPU model this controller last asked the capture window to load (null = nothing asked). */
  let windowModel = null;
  /** Restores in flight, so a test (or shutdown) can wait for them. */
  const background = new Set();

  const activeOf = () => {
    const s = engine.state;
    return s ? { modelId: s.modelId, engine: s.engine } : null;
  };

  const choices = () => (engine.state ? choicesOf(engine.state) : null);
  const modesOf = (id) => {
    const row = rowFor(reg, id);
    return row && Array.isArray(row.modes) ? row.modes : MODES;
  };

  function snapshot() {
    const out = {};
    for (const [id, j] of jobs) out[id] = { ...j };
    return {
      rev,
      active: activeOf(),
      choices: choices(),
      pending: run ? { modelId: run.modelId, jobId: run.jobId, ...(run.mode ? { mode: run.mode } : {}) } : null,
      jobs: out,
    };
  }

  function emit() {
    rev += 1;
    try { broadcast('model:selection', snapshot()); } catch (_e) { /* a window going away must not stop a job */ }
  }

  /** Replace a job's facts and push (only a visible change is pushed). */
  function setJob(modelId, jobId, patch) {
    const prev = jobs.get(modelId) || {};
    const next = { jobId, at: now(), ...patch };
    // A percentage never goes backwards within a job.
    if (typeof next.pct === 'number' && prev.jobId === jobId && typeof prev.pct === 'number') next.pct = Math.max(prev.pct, next.pct);
    for (const k of Object.keys(next)) if (next[k] === undefined || next[k] === null) delete next[k];
    const same = prev.jobId === next.jobId && prev.phase === next.phase && prev.pct === next.pct
      && prev.reason === next.reason && prev.code === next.code && prev.failedPhase === next.failedPhase;
    jobs.set(modelId, next);
    if (!same) emit();
  }

  const alive = (job) => run === job;

  /** A job's own writes: ignored once it has been superseded. */
  function phase(job, name, extra = {}) {
    if (!alive(job)) return false;
    setJob(job.modelId, job.jobId, { phase: name, ...extra });
    log(`ModelSelect: ${job.modelId} job ${job.jobId} ${name}${typeof extra.pct === 'number' ? ` ${extra.pct}%` : ''}`);
    return true;
  }

  function fail(job, failedPhase, code, reason) {
    if (!alive(job)) return { superseded: true };
    const text = shortText(reason) || 'The model could not be loaded.';
    setJob(job.modelId, job.jobId, { phase: 'failed', failedPhase, code: code || 'failed', reason: text });
    log(`ModelSelect: ${job.modelId} job ${job.jobId} failed in ${failedPhase} code=${code || 'failed'} reason=${text}`);
    run = null;
    emit();
    return { failed: true, failedPhase, code, reason: text };
  }

  // ── GPU: the capture window ──

  function sendLoad(modelId, jobId) {
    const win = getHiddenWindow();
    if (!win || (typeof win.isDestroyed === 'function' && win.isDestroyed())) return false;
    windowModel = modelId;
    win.webContents.send('webgpu:load', { modelId, jobId });
    return true;
  }

  /** Listens for the window's answer about `modelId` BEFORE the load is requested. */
  function waitForLoad(job, modelId) {
    return new Promise((resolve) => {
      let timer = null;
      let off = () => {};
      const finish = (value) => {
        if (!off) return;
        off = null;
        clearTimeout(timer);
        job.abort = null;
        resolve(value);
      };
      off = engine.onGpuReport((report) => {
        if (report.modelId !== modelId) return;
        if (report.kind === 'ready' && report.ready) finish({ ok: true });
        else if (report.kind === 'failed' && (report.failure || {}).kind !== 'cancelled') finish({ ok: false, failure: report.failure || {} });
      });
      const unsubscribe = off;
      off = () => unsubscribe();
      job.abort = () => finish({ superseded: true });
      timer = setTimeout(() => finish({ timeout: true }), gpuLoadDeadlineMs);
    });
  }

  /** Bring the previous GPU model back after the window dropped it for a load that failed. */
  function restoreGpu(previousId) {
    if (!previousId || windowModel === previousId) return;
    log(`ModelSelect: restoring ${previousId} in the capture window`);
    sendLoad(previousId, `restore-${++seq}`);
  }

  // ── The proofs ──

  async function proveCpu(job) {
    const r = await engine.localSidecarAdapter.probe(job.modelId);
    if (!alive(job)) return { superseded: true };
    return r.success ? { ok: true } : { ok: false, code: r.code || 'run-failed', reason: r.error };
  }

  async function proveRemote(job) {
    const remote = engine.remoteAdapter;
    const avail = await remote.isAvailable();
    if (!alive(job)) return { superseded: true };
    if (!avail.available) return { ok: false, code: 'unreachable', reason: avail.error || 'The server did not answer.' };
    try {
      await remote.switchModel(job.modelId);
    } catch (error) {
      if (!alive(job)) return { superseded: true };
      // A server with no switch route serves its one model regardless: fine.
      if (!error.unsupported) return { ok: false, code: 'server-refused', reason: error.message };
    }
    return alive(job) ? { ok: true } : { superseded: true };
  }

  async function proveGpu(job, previous) {
    const id = job.modelId;
    const st = engine.state;
    // The model is already the loaded one: a re-select of a working model has nothing to load.
    if (st && st.modelId === id && st.status === 'ready' && (windowModel === null || windowModel === id)) return { ok: true };
    const restoreId = previous.engine === 'webgpu' && previous.modelId !== id ? previous.modelId : null;
    const started = now();
    for (;;) {
      const waiting = waitForLoad(job, id);
      if (!sendLoad(id, job.jobId)) {
        if (job.abort) job.abort();
        return { ok: false, code: 'no-window', reason: 'The capture window is not available.' };
      }
      const res = await waiting;
      if (res.superseded || !alive(job)) return { superseded: true };
      if (res.ok) return { ok: true };
      if (res.timeout) {
        return { ok: false, code: 'timeout', reason: `The model did not finish loading in ${Math.round(gpuLoadDeadlineMs / 1000)} s.`, restoreId };
      }
      const f = res.failure || {};
      // The window is recording or transcribing and touched nothing: ask again when it is free.
      if (f.code === 'busy' && now() - started < gpuLoadDeadlineMs) {
        log(`ModelSelect: ${id} job ${job.jobId} waiting: the capture window is busy`);
        await new Promise((resolve) => setTimeout(resolve, busyRetryMs));
        if (!alive(job)) return { superseded: true };
        continue;
      }
      return { ok: false, code: f.code || f.kind || 'load-failed', reason: f.message || 'The GPU could not load this model.', restoreId };
    }
  }

  // ── One job ──

  async function execute(job) {
    const id = job.modelId;
    const kind = engineForModel(id);
    const previous = activeOf() || { modelId: null, engine: null };
    const before = choices();
    const plan = modelIpc.installPlan(id);
    try {
      if (plan.known && !plan.bundled) {
        if (plan.needsInstall) {
          if (!phase(job, 'downloading', { pct: 0 })) return;
          const r = await modelIpc.install(id, plan.variant, { wait: true });
          if (!alive(job)) return;
          if (!r.success) return fail(job, 'downloading', r.code || 'install-failed', r.error);
        }
        if (!phase(job, 'verifying')) return;
        const v = await modelIpc.verifyFiles(id, plan.variant);
        if (!alive(job)) return;
        if (!v.ok) return fail(job, 'verifying', v.code, v.reason);
      }

      if (!phase(job, 'loading')) return;
      let proof;
      if (kind === 'webgpu') proof = await proveGpu(job, previous);
      else if (kind === 'local') proof = await proveCpu(job);
      else proof = await proveRemote(job);
      if (proof.superseded || !alive(job)) return;
      if (!proof.ok) {
        const out = fail(job, 'loading', proof.code, proof.reason);
        if (proof.restoreId) restoreGpu(proof.restoreId);
        return out;
      }

      // Let the capture window's own reply finish before anything announces "ready".
      await tick();
      if (!alive(job)) return;

      const c = await engine.commitModel(id, { ready: true, ...(job.mode ? { mode: job.mode } : {}) });
      if (!alive(job)) return;
      if (!c.success) return fail(job, 'loading', c.code || 'commit-failed', c.error);

      if (kind === 'webgpu') windowModel = id;
      else if (windowModel) {
        // A GPU load this job (or a superseded one) asked for is not wanted any more: the other
        // mode's GPU model comes back if it is still resident, else the GPU is released.
        const now2 = activeOf();
        if (now2 && now2.engine === 'webgpu') restoreGpu(now2.modelId);
        else {
          if (previous.engine !== 'webgpu') engine.releaseGpu();
          windowModel = null;
        }
      }
      const previousId = job.mode && before ? before[job.mode] : previous.modelId;
      probation = kind === 'remote' || !previousId ? null : { modelId: id, previousId, mode: job.mode };
      setJob(id, job.jobId, { phase: 'ready' });
      log(`ModelSelect: ${id} job ${job.jobId} ready (active)`);
      run = null;
      emit();
      // Keep this CPU model resident for the first dictation. Fire and forget: never blocks or fails the selection.
      if (kind === 'local' && typeof engine.prewarmCpu === 'function') {
        try { Promise.resolve(engine.prewarmCpu(id)).catch(() => {}); } catch (_e) { /* optional speed-up */ }
      }
      if (!job.viaWrapper) {
        try {
          const row = rowFor(reg, id);
          if (row) modelIpc.detailLine('select', row, plan.variant);
        } catch (_e) { /* logging must never fail a selection */ }
      }
    } catch (error) {
      fail(job, 'loading', 'internal', error && error.message);
    }
  }

  // ── Public ──

  /**
   * Start (or supersede with) a select job.
   * @returns {{accepted: true, jobId: number, done: Promise<void>} | {accepted: false, code: string, reason: string}}
   */
  function startJob(modelId, { viaWrapper = false, mode } = {}) {
    if (typeof modelId !== 'string' || !modelId || modelId.length > 200) {
      return { accepted: false, code: 'BAD_INPUT', reason: 'A model id is required.' };
    }
    if (mode !== undefined && mode !== null && !MODES.includes(mode)) {
      return { accepted: false, code: 'BAD_INPUT', reason: 'The mode must be recorded or live.' };
    }
    const row = rowFor(reg, modelId);
    const sel = selectability(row);
    if (!sel.ok) {
      log(`ModelSelect: ${modelId} refused (${sel.code})`);
      return { accepted: false, code: sel.code, reason: sel.reason };
    }
    if (mode && !modesOf(modelId).includes(mode)) {
      return { accepted: false, code: 'mode-unsupported', reason: `${(row && row.short) || modelId} cannot be used for that mode.` };
    }

    const old = run;
    const job = { modelId, jobId: ++seq, mode: mode || undefined, viaWrapper, abort: null, done: null };
    if (old) {
      // The older job is abandoned: its late replies change nothing. A download
      // it started may finish and stays installed; it is cancelled only to let
      // this one start sooner when this one needs a download too.
      run = job;
      setJob(old.modelId, old.jobId, { phase: 'idle' });
      log(`ModelSelect: ${old.modelId} job ${old.jobId} superseded by ${modelId} job ${job.jobId}`);
      if (typeof old.abort === 'function') old.abort();
      try {
        const oldPlan = modelIpc.installPlan(old.modelId);
        const newPlan = modelIpc.installPlan(modelId);
        if (oldPlan.known && !oldPlan.bundled && newPlan.needsInstall && old.modelId !== modelId) modelIpc.cancel(old.modelId, oldPlan.variant);
      } catch (_e) { /* best effort */ }
    }
    run = job;
    // The first push shows the job exists; the first phase follows at once.
    setJob(modelId, job.jobId, { phase: 'idle' });
    job.done = Promise.resolve().then(() => execute(job));
    return { accepted: true, jobId: job.jobId, job };
  }

  /** `model:select`. */
  function select(modelId, opts) {
    const r = startJob(modelId, opts);
    if (!r.accepted) return r;
    return { accepted: true, jobId: r.jobId };
  }

  /**
   * `engine.switchModel`: the same job, resolved when it ends.
   * @returns {Promise<{success: boolean, modelId?: string, superseded?: boolean, error?: string, code?: string}>}
   */
  async function switchAndWait(modelId) {
    const r = startJob(modelId, { viaWrapper: true });
    if (!r.accepted) return { success: false, error: r.reason, code: r.code };
    await r.job.done;
    const j = jobs.get(modelId);
    if (!j || j.jobId !== r.jobId) return { success: true, modelId, superseded: true };
    if (j.phase === 'ready') return { success: true, modelId };
    if (j.phase === 'failed') return { success: false, modelId, error: j.reason, code: j.code };
    return { success: true, modelId, superseded: true };
  }

  // ── The GPU swap a press asks for ──

  const busy = (reason) => ({ accepted: false, code: 'busy', reason });

  /**
   * `model:activate`: a press needs a GPU choice that is not resident. Only the resident model moves (status
   * 'loading'); the capture window disposes the old one and loads the new one off `engine:state`. Refused while
   * a select runs or a GPU model is still loading, so a load in flight is never superseded.
   */
  async function activate(modelId) {
    const sel = selectability(rowFor(reg, modelId));
    if (typeof modelId !== 'string' || !modelId || engineForModel(modelId) !== 'webgpu') {
      return { accepted: false, code: 'BAD_INPUT', reason: 'A GPU model id is required.' };
    }
    if (!sel.ok) return { accepted: false, code: sel.code, reason: sel.reason };
    const chosen = choices();
    if (!chosen || (chosen.recorded !== modelId && chosen.live !== modelId)) {
      return { accepted: false, code: 'not-chosen', reason: 'That model is not chosen for either mode.' };
    }
    if (run || activating) return busy('A model is being switched.');
    const st = engine.state;
    if (st.modelId === modelId) return { accepted: true };
    const stuck = swap && swap.modelId === st.modelId && now() - swap.at > gpuLoadDeadlineMs;
    if (st.engine === 'webgpu' && (st.status === 'loading' || st.status === 'downloading') && !stuck) {
      return busy('The GPU is still loading a model.');
    }
    activating = true;
    try {
      const c = await engine.commitModel(modelId, { ready: false, resident: true });
      if (!c.success) return { accepted: false, code: c.code || 'commit-failed', reason: shortText(c.error) };
      windowModel = modelId;
      swap = { modelId, at: now() };
      log(`ModelSelect: ${modelId} swapped in for a press`);
      setJob(modelId, ++seq, { phase: 'loading' });
      return { accepted: true };
    } finally {
      activating = false;
    }
  }

  // ── Probation ──

  /**
   * A dictation ended on `modelId`. The first success makes the choice final; a
   * model failure before that reverts to the model that worked.
   */
  function noteDictation({ modelId, success, code } = {}) {
    if (!probation || probation.modelId !== modelId) return;
    if (success) {
      log(`ModelSelect: ${modelId} produced its first dictation; the choice stands`);
      probation = null;
      return;
    }
    if (!MODEL_FAILURE_CODES.has(code)) return;
    revert(`its first dictation failed (${code})`);
  }

  /** Probation failed: go back to the previous model, say why, and mark the new one failed. */
  function revert(why) {
    const p = probation;
    probation = null;
    const chosen = choices();
    const inUse = p && (p.mode && chosen ? chosen[p.mode] : (activeOf() || {}).modelId);
    if (!p || inUse !== p.modelId || !p.previousId || p.previousId === p.modelId) return Promise.resolve();
    log(`ModelSelect: ${p.modelId} ${why}; going back to ${p.previousId}`);
    const prevKind = engineForModel(p.previousId);
    const work = engine.commitModel(p.previousId, { ready: prevKind !== 'webgpu', ...(p.mode ? { mode: p.mode } : {}) }).then((c) => {
      if (!c.success) {
        log(`ModelSelect: could not go back to ${p.previousId} (${shortText(c.error)})`);
        return;
      }
      const jobId = ++seq;
      setJob(p.modelId, jobId, {
        phase: 'failed', failedPhase: 'first-use', code: 'first-use', reason: `It failed on its first use, so ${p.previousId} is back in use.`,
      });
      if (prevKind === 'webgpu') {
        setJob(p.previousId, jobId, { phase: 'loading' });
        sendLoad(p.previousId, `restore-${jobId}`);
      } else {
        setJob(p.previousId, jobId, { phase: 'ready' });
        const resident = activeOf();
        if (windowModel && !(resident && resident.engine === 'webgpu')) { engine.releaseGpu(); windowModel = null; }
      }
    });
    background.add(work);
    work.finally(() => background.delete(work));
    return work;
  }

  // Window reports that no running job is waiting for: a model that was reloaded
  // for a revert/restore settles its job; a committed model that fails to run
  // while still on probation reverts.
  engine.onGpuReport((report) => {
    if (!report.modelId) return;
    if (report.kind === 'ready' && report.ready) {
      const j = jobs.get(report.modelId);
      const act = activeOf();
      if (j && j.phase === 'loading' && act && act.modelId === report.modelId && !(run && run.modelId === report.modelId)) {
        setJob(report.modelId, j.jobId, { phase: 'ready' });
      }
    } else if (report.kind === 'failed' && (report.failure || {}).kind !== 'cancelled') {
      // A swap or restore load nobody else is waiting for: the row must not stay "loading".
      const j = jobs.get(report.modelId);
      if (j && j.phase === 'loading' && !(run && run.modelId === report.modelId)) {
        setJob(report.modelId, j.jobId, {
          phase: 'failed', failedPhase: 'loading', code: 'load-failed', reason: shortText((report.failure || {}).reason) || 'The model could not be loaded.',
        });
      }
      if (probation && probation.modelId === report.modelId && !(run && run.modelId === report.modelId)) {
        revert('the capture window could not run it');
      }
    }
  });

  // ── Boot ──

  /**
   * Prove the restored CPU or server choice once in the background. A failure
   * only marks the record and the row: nothing is switched for the user.
   */
  async function proveActive() {
    const act = activeOf();
    if (!act || act.engine === 'webgpu' || run) return { skipped: true };
    const row = rowFor(reg, act.modelId);
    if (act.engine === 'local' && (!row || row.bundled)) return { skipped: true };
    const job = { modelId: act.modelId, jobId: ++seq, viaWrapper: true, abort: null, done: null };
    run = job;
    phase(job, 'loading');
    const proof = act.engine === 'local' ? await proveCpu(job) : await proveRemote(job);
    if (!alive(job)) return { superseded: true };
    if (proof.ok) {
      engine.noteProof({ modelId: act.modelId, ok: true });
      setJob(act.modelId, job.jobId, { phase: 'ready' });
      run = null;
      emit();
      return { ok: true };
    }
    engine.noteProof({ modelId: act.modelId, ok: false, message: proof.reason });
    return fail(job, 'loading', proof.code, proof.reason);
  }

  // ── IPC ──

  function register(ipcMain) {
    ipcMain.handle('model:select', async (_event, modelId, mode) => {
      try { return select(modelId, { mode }); } catch (error) {
        return { accepted: false, code: 'INTERNAL', reason: shortText(error && error.message) };
      }
    });
    ipcMain.handle('model:activate', async (_event, modelId) => {
      try { return await activate(modelId); } catch (error) {
        return { accepted: false, code: 'INTERNAL', reason: shortText(error && error.message) };
      }
    });
    ipcMain.handle('model:get-selection', async () => snapshot());
  }

  const api = {
    register,
    select,
    activate,
    switchAndWait,
    noteDictation,
    proveActive,
    snapshot,
    jobs: () => Object.fromEntries([...jobs].map(([id, j]) => [id, { ...j }])),
    /** True while the user's own select of `modelId` is loading it (ensure may then fetch the variant it needs). */
    isLoading: (modelId) => Boolean(run && run.modelId === modelId && (jobs.get(modelId) || {}).phase === 'loading'),
    /** Wait for background work (restores) to finish; for tests and shutdown. */
    async idle() { while (background.size) await Promise.all([...background]); },
    probation: () => (probation ? { ...probation } : null),
  };

  engine.setSelectionController(api);
  modelIpc.setSelection(api);
  modelIpc.setMayInstall((modelId) => api.isLoading(modelId));
  // Percent of the download in flight, as the job's own number.
  modelIpc.onInstallProgress((p) => {
    if (!run || run.modelId !== p.modelId) return;
    const j = jobs.get(p.modelId);
    if (!j || j.phase !== 'downloading' || typeof p.pct !== 'number') return;
    setJob(p.modelId, run.jobId, { phase: 'downloading', pct: Math.min(100, Math.max(0, Math.round(p.pct))) });
  });

  return api;
}

module.exports = { createModelSelection, MODEL_FAILURE_CODES, GPU_LOAD_DEADLINE_MS, TERMINAL, shortText };
