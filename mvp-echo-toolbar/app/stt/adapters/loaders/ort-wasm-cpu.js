/**
 * Shared host for the ORT CPU loaders (Cohere Nano, Fluid Mini): a resident worker_thread per model that
 * runs the shared ORT cores on ONNX Runtime Web's WASM CPU EP. No native binary, no CDN, no spawn per
 * dictation: the model loads once and stays loaded (idle workers are closed after IDLE_MS).
 *
 * `makeLoader` builds a loader with the same contract as the sherpa and Cactus ones
 * (`transcribe(audioPath, ctx)`, `isAvailable`, `getHealth`). It has NO `buildArgs`, so the persistent
 * sherpa host never tries to take these rows. Nothing here throws or logs dictated text.
 */
const path = require('path');
const fs = require('fs');
const { Worker } = require('worker_threads');
const { log } = require('../../../main/logger');

const IDLE_MS = 10 * 60 * 1000;
const DEFAULT_TIMEOUT_MS = 180000;
const LOAD_TIMEOUT_MS = 300000;

/** In a packaged app native-adjacent files live in app.asar.unpacked: workers cannot start from inside the archive. */
const unpackedPath = (p) => {
  if (!/app\.asar[\\/]/.test(p)) return p;
  const swapped = p.replace(/app\.asar([\\/])/, 'app.asar.unpacked$1');
  return fs.existsSync(swapped) ? swapped : p;
};

/** The pinned onnxruntime-web (Node entry) and its dist folder, or throws. */
function resolveOrtEntry(resolve = require.resolve) {
  const entry = unpackedPath(resolve('onnxruntime-web'));
  const dist = path.dirname(entry);
  const pkg = JSON.parse(fs.readFileSync(path.join(dist, '..', 'package.json'), 'utf8'));
  return { entry, dist: dist + path.sep, version: pkg.version };
}

/** The worker may only read ORT's wasm from a local folder. */
function assertLocalWasmPaths(p) {
  if (typeof p !== 'string' || /^https?:\/\//i.test(p) || /cdn\./i.test(p)) {
    throw new Error('ORT wasm files must come from a local folder, not a CDN');
  }
}

const workerFile = () => unpackedPath(path.join(__dirname, 'ort-cpu-worker.mjs'));

/** key -> {worker, ready: Promise, pending: Map, idle: Timer, stats} */
const hosts = new Map();
const stats = new Map(); // row id -> {loadMs, ep, ortVersion, calls}

function dropHost(key, why) {
  const h = hosts.get(key);
  if (!h) return;
  hosts.delete(key);
  clearTimeout(h.idle);
  for (const p of h.pending.values()) p.reject(new Error(why));
  h.pending.clear();
  h.worker.terminate().catch(() => {});
}

function startHost(key, spec) {
  const ort = resolveOrtEntry();
  assertLocalWasmPaths(ort.dist);
  const worker = new Worker(workerFile(), {
    workerData: { kind: spec.kind, files: spec.files, threads: spec.threads, ortEntry: ort.entry, ortDir: ort.dist },
  });
  worker.unref(); // an idle model must never keep the app alive
  const h = { worker, pending: new Map(), idle: null, nextId: 1, ort };
  h.ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => { reject(new Error('model load timed out')); dropHost(key, 'model load timed out'); }, LOAD_TIMEOUT_MS);
    timer.unref();
    h.onReady = (m) => { clearTimeout(timer); resolve(m); };
    h.onLoadError = (e) => { clearTimeout(timer); reject(new Error(e)); };
  });
  h.ready.catch(() => {});
  worker.on('message', (m) => {
    if (m.type === 'ready') {
      stats.set(spec.rowId, { loadMs: m.loadMs, ep: m.ep, ortVersion: m.ortVersion || ort.version, calls: 0 });
      log(`OrtCpu: ${spec.rowId} loaded in ${m.loadMs}ms (ep=${m.ep}, ort ${m.ortVersion || ort.version})`);
      h.onReady(m); return;
    }
    if (m.type === 'error' && m.id === undefined) { h.onLoadError(m.error); dropHost(key, m.error); return; }
    const p = h.pending.get(m.id);
    if (!p) return;
    h.pending.delete(m.id);
    if (m.type === 'result') p.resolve(m); else p.reject(new Error(m.error));
  });
  worker.on('error', (e) => { h.onLoadError(e.message); dropHost(key, `worker error: ${e.message}`); });
  worker.on('exit', () => { if (hosts.get(key) === h) dropHost(key, 'worker exited'); });
  return h;
}

async function transcribeWith(spec, audioPath, timeoutMs) {
  const key = `${spec.rowId}|${JSON.stringify(spec.files)}|${spec.threads}`;
  let h = hosts.get(key);
  if (!h) { h = startHost(key, spec); hosts.set(key, h); }
  clearTimeout(h.idle);
  try {
    await h.ready;
    const id = h.nextId++;
    const result = await new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        h.pending.delete(id);
        reject(new Error(`no answer in ${Math.round(timeoutMs / 1000)}s`));
        if (hosts.get(key) === h) dropHost(key, 'a decode timed out'); // the worker is stuck: never reuse it
      }, timeoutMs);
      h.pending.set(id, { resolve: (m) => { clearTimeout(t); resolve(m); }, reject: (e) => { clearTimeout(t); reject(e); } });
      h.worker.postMessage({ op: 'transcribe', id, audioPath });
    });
    const s = stats.get(spec.rowId); if (s) s.calls++;
    return result;
  } finally {
    const cur = hosts.get(key);
    if (cur === h) { h.idle = setTimeout(() => dropHost(key, 'idle'), IDLE_MS); h.idle.unref(); }
  }
}

const roleOf = (f) => String((f && f.arg) || '').replace(/^-+/, '');
function filesByRole(files) {
  const out = {};
  for (const f of files || []) if (f && f.path && roleOf(f)) out[roleOf(f)] = f.path;
  return out;
}

/**
 * @param {{name:string, kind:string, roles:string[]}} def
 */
function makeLoader({ name, kind, roles }) {
  const have = (files) => { const m = filesByRole(files); return roles.every((r) => m[r] && fs.existsSync(m[r])); };
  return {
    name,
    runtime: true,
    requiredArgs: roles,

    /** ctx: {row, files:[{arg,path}], timeoutMs?, numThreads?} (binaryPath, spawnImpl, cwd are not used) */
    async transcribe(audioPath, ctx = {}) {
      const t0 = Date.now();
      try {
        if (!have(ctx.files)) {
          const missing = roles.filter((r) => !filesByRole(ctx.files)[r]);
          return { success: false, text: '', error: `model files missing for: ${(missing.length ? missing : roles).join(', ')}`, code: 'not-installed' };
        }
        const threads = Number.isInteger(ctx.numThreads) && ctx.numThreads > 0 ? ctx.numThreads : 4;
        const spec = { rowId: (ctx.row && ctx.row.id) || name, kind, files: filesByRole(ctx.files), threads };
        const r = await transcribeWith(spec, audioPath, ctx.timeoutMs || DEFAULT_TIMEOUT_MS);
        log(`OrtCpu: ${spec.rowId} decoded in ${r.ms}ms, ${(r.text || '').length} chars`);
        const st = stats.get(spec.rowId);
        return { success: true, text: r.text, processingTime: Date.now() - t0, executionProvider: st ? st.ep : null };
      } catch (err) {
        return { success: false, text: '', error: `${name} error: ${err.message}`, code: 'run-failed', processingTime: Date.now() - t0 };
      }
    },

    async isAvailable(ctx = {}) { return have(ctx.files); },

    async getHealth(ctx = {}) {
      const ok = have(ctx.files);
      const s = stats.get((ctx.row && ctx.row.id) || name);
      return {
        gpu: null,
        model: (ctx.row && ctx.row.id) || null,
        status: ok ? 'ready' : 'missing',
        reason: null,
        ep: s ? s.ep : null,
        extra: s ? { loadMs: s.loadMs, ortVersion: s.ortVersion, resident: true } : { resident: false },
      };
    },
  };
}

async function disposeAll() {
  for (const key of [...hosts.keys()]) dropHost(key, 'disposed');
}

module.exports = {
  makeLoader, disposeAll, resolveOrtEntry, assertLocalWasmPaths, unpackedPath, filesByRole,
  lastStats: (id) => stats.get(id) || null,
};
