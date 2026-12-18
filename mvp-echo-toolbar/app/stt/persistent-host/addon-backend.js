/**
 * Persistent CPU backend on the sherpa-onnx-node addon (in-process, no server
 * and no socket at all). The model lives in a worker thread so loading and
 * decoding never block the main thread.
 *
 * `configFromArgs` turns the one-shot loader's CLI arguments into the addon's
 * OfflineRecognizer config, so the row definitions stay the single source.
 * Layouts it does not know (Cohere, anything new) are refused and the caller
 * uses spawn-per-call.
 */
const path = require('path');
const { Worker } = require('worker_threads');

const flagMap = (args) => {
  const m = new Map();
  for (const a of args.slice(0, -1)) {
    const mm = /^--([^=]+)=(.*)$/.exec(a);
    if (mm) m.set(mm[1], mm[2]);
  }
  return m;
};

/** @returns {{ok:true, config:object}|{ok:false, error:string}} */
function configFromArgs(args) {
  if (!Array.isArray(args)) return { ok: false, error: 'no arguments' };
  const f = flagMap(args);
  const tokens = f.get('tokens');
  const numThreads = parseInt(f.get('num-threads') || '2', 10) || 2;
  const base = { tokens, numThreads, provider: 'cpu', debug: 0 };
  let modelConfig;
  if (f.has('nemo-ctc-model') && tokens) {
    modelConfig = { ...base, nemoCtc: { model: f.get('nemo-ctc-model') } };
  } else if (f.has('encoder') && f.has('decoder') && f.has('joiner') && tokens) {
    modelConfig = { ...base, transducer: { encoder: f.get('encoder'), decoder: f.get('decoder'), joiner: f.get('joiner') } };
    if (f.has('model-type')) modelConfig.modelType = f.get('model-type');
  } else {
    return { ok: false, error: 'model layout not supported by the addon host' };
  }
  return { ok: true, config: { featConfig: { sampleRate: 16000, featureDim: 80 }, modelConfig } };
}

/** Inside a packaged app the native addon cannot load from the asar. */
const unpacked = (p) => p.replace(`app.asar${path.sep}`, `app.asar.unpacked${path.sep}`);

/**
 * Start a worker, load the model in it, and return {decode, dispose}.
 * Rejects if the addon is not installed or the model does not load.
 * A decode gets `decodeTimeoutMs` plus the length of its audio; past that the host is dead.
 */
function createWorkerHost({ config, timeoutMs = 90000, decodeTimeoutMs = 120000, addonPath }) {
  return new Promise((resolve, reject) => {
    let worker;
    try {
      worker = new Worker(unpacked(path.join(__dirname, 'addon-worker.js')), { workerData: { addonPath } });
    } catch (err) { reject(err); return; }
    let nextId = 1; const pending = new Map(); let dead = false; let hung = false; let ready = false;
    const failAll = (err) => { dead = true; for (const p of pending.values()) p.reject(err); pending.clear(); };
    const timer = setTimeout(() => { reject(new Error('addon host did not load in time')); worker.terminate(); }, timeoutMs);
    worker.on('error', (err) => { clearTimeout(timer); if (!ready) reject(err); failAll(err); });
    worker.on('exit', () => { clearTimeout(timer); const e = new Error('addon worker exited'); if (!ready) reject(e); failAll(e); });
    worker.on('message', (m) => {
      if (m.type === 'ready') { ready = true; clearTimeout(timer); resolve(host); return; }
      if (m.type === 'error' && m.id === undefined) { clearTimeout(timer); reject(new Error(m.error)); worker.terminate(); return; }
      const p = pending.get(m.id); if (!p) return; pending.delete(m.id);
      if (m.type === 'result') p.resolve(m.text); else p.reject(new Error(m.error));
    });
    const host = {
      decode(samples, sampleRate) {
        if (dead) return Promise.reject(new Error('addon worker is gone'));
        return new Promise((res, rej) => {
          const id = nextId++;
          const limit = decodeTimeoutMs + Math.round((samples.length / sampleRate) * 1000);
          const t = setTimeout(() => {
            hung = true;
            failAll(new Error(`no answer from the decode in ${Math.round(limit / 1000)}s`));
            // Not awaited: a thread stuck in native code only exits when that call returns.
            worker.terminate().catch(() => {});
          }, limit);
          pending.set(id, { resolve: (v) => { clearTimeout(t); res(v); }, reject: (e) => { clearTimeout(t); rej(e); } });
          worker.postMessage({ type: 'decode', id, samples, sampleRate }, [samples.buffer]);
        });
      },
      async dispose() { dead = true; if (hung) return; try { await worker.terminate(); } catch (_e) { /* gone already */ } },
    };
    worker.postMessage({ type: 'init', config });
  });
}

module.exports = { configFromArgs, createWorkerHost };
