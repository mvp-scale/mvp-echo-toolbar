/**
 * Persistent CPU backend on the sherpa-onnx-node addon (no server and no socket
 * at all). The model lives in its own Electron utility process, so loading and
 * decoding never block the main thread, a native crash takes only that process
 * down, and a stuck decode is ended by killing it. The process handling follows
 * OpenWhispr's cohereOnnxServer.js (MIT, commit 21d7175): per-request deadline
 * that kills the child, pending requests rejected on exit.
 *
 * `configFromArgs` turns the one-shot loader's CLI arguments into the addon's
 * OfflineRecognizer config, so the row definitions stay the single source.
 * Layouts it does not know (Cohere, anything new) are refused and the caller
 * uses spawn-per-call.
 */
const path = require('path');

const SERVICE_NAME = 'mvp-echo-stt';
/** A process that has not exited this long after kill() is killed outright. */
const KILL_GRACE_MS = 2000;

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

/** The default `fork` port: Electron's utilityProcess (main process, after app ready). */
function utilityFork(modulePath, args, options) {
  const { utilityProcess } = require('electron');
  if (!utilityProcess) throw new Error('no utility process in this runtime');
  return utilityProcess.fork(modulePath, args, options);
}

/** The process is gone or unusable: the caller counts these against its restart cap. */
const died = (message) => Object.assign(new Error(message), { hostDied: true });

/**
 * Start the host process, load the model in it, and return {decode, dispose}.
 * Rejects if the addon is not installed or the model does not load.
 * A decode gets `decodeTimeoutMs` plus the length of its audio; past that the process is killed.
 * `onExit(err)` reports a process that died with nothing pending (no request to reject).
 * MessagePortMain transfers only ports, so the samples are copied to the process.
 */
function createWorkerHost({ config, timeoutMs = 90000, decodeTimeoutMs = 120000, addonPath, fork = utilityFork, onExit }) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = fork(unpacked(path.join(__dirname, 'addon-worker.js')), [], { serviceName: SERVICE_NAME, stdio: 'ignore' });
    } catch (err) { reject(err); return; }
    let nextId = 1; const pending = new Map(); let dead = false; let ready = false;
    let exitSeen; const exited = new Promise((r) => { exitSeen = r; });
    let killTimer = null;
    const kill = () => {
      try { child.kill(); } catch (_e) { /* gone already */ }
      if (killTimer) return;
      const { pid } = child;
      killTimer = setTimeout(() => { try { if (pid) process.kill(pid, 'SIGKILL'); } catch (_e) { /* gone already */ } }, KILL_GRACE_MS);
      if (killTimer.unref) killTimer.unref();
    };
    const failAll = (err) => { dead = true; for (const p of pending.values()) p.reject(err); pending.clear(); };
    const giveUp = (err) => { failAll(err); kill(); };
    const timer = setTimeout(() => { reject(new Error('addon host did not load in time')); giveUp(died('addon host did not load in time')); }, timeoutMs);
    child.on('error', () => { /* a fatal V8 error: 'exit' follows */ });
    child.once('spawn', () => { child.postMessage({ type: 'init', config, addonPath }); });
    child.once('exit', (code, signal) => {
      clearTimeout(timer); clearTimeout(killTimer); exitSeen();
      const err = died(`addon process exited (code ${signal || code})`);
      const unnoticed = ready && !dead && pending.size === 0;
      if (!ready) reject(err);
      failAll(err);
      if (unnoticed && onExit) onExit(err);
    });
    child.on('message', (m) => {
      if (m.type === 'ready') { ready = true; clearTimeout(timer); resolve(host); return; }
      if (m.type === 'error' && m.id === undefined) { clearTimeout(timer); reject(new Error(m.error)); giveUp(new Error(m.error)); return; }
      const p = pending.get(m.id); if (!p) return; pending.delete(m.id);
      if (m.type === 'result') p.resolve(m.text); else p.reject(new Error(m.error));
    });
    const host = {
      decode(samples, sampleRate) {
        if (dead) return Promise.reject(died('addon process is gone'));
        return new Promise((res, rej) => {
          const id = nextId++;
          const limit = decodeTimeoutMs + Math.round((samples.length / sampleRate) * 1000);
          const t = setTimeout(() => giveUp(died(`no answer from the decode in ${Math.round(limit / 1000)}s`)), limit);
          pending.set(id, { resolve: (v) => { clearTimeout(t); res(v); }, reject: (e) => { clearTimeout(t); rej(e); } });
          try { child.postMessage({ type: 'decode', id, samples, sampleRate }); } catch (err) { pending.get(id).reject(err); pending.delete(id); }
        });
      },
      async dispose() {
        failAll(new Error('addon host disposed'));
        kill();
        let t;
        await Promise.race([exited, new Promise((r) => { t = setTimeout(r, KILL_GRACE_MS + 500); if (t.unref) t.unref(); })]);
        clearTimeout(t);
      },
    };
  });
}

module.exports = { configFromArgs, createWorkerHost, SERVICE_NAME };
