/**
 * Persistent CPU host: keeps ONE sherpa model resident between dictations
 * instead of spawning sherpa-onnx-offline (which reloads the model on every call).
 *
 * Default backend 'addon': the sherpa-onnx-node addon in a worker thread (no
 * server, no socket). Legacy backend 'websocket' (opt-in only) drives
 * sherpa-onnx-offline-websocket-server over loopback.
 *
 * Contract: `transcribe` never throws and never loses the dictation. Anything
 * that is not a clean answer resolves `{success:false, fallback:true, ...}` and
 * the caller runs the ordinary spawn-per-call path. After a failure the host is
 * left alone for `cooldownMs` so a broken server is not respawned on every call.
 *
 * Creates no files (the server's log goes to the null device) and logs sizes
 * and timings only, never text. Cactus is declined: its runner has no audio
 * server (`--serve` is text only, V).
 *
 * Off switch: MVP_PERSISTENT_HOST=0.
 */
const net = require('net');
const os = require('os');
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');
const wire = require('./wire');
const addonBackend = require('./addon-backend');
const { log: appLog } = require('../../main/logger');
const { trackChild } = require('../../main/child-registry');

const START_TIMEOUT_MS = 90000;
const CALL_TIMEOUT_MS = 120000;
const COOLDOWN_MS = 5 * 60 * 1000;
const DECLINED_LOADERS = new Set(['cactus']);

const decline = (error) => ({ success: false, text: '', fallback: true, error });

async function defaultPickPort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}

/** Resolve once something accepts TCP connections on the port; reject on timeout or if `isDead()`. */
function defaultWaitListening(port, timeoutMs, isDead) {
  const t0 = Date.now();
  return new Promise((resolve, reject) => {
    const attempt = () => {
      if (isDead()) { reject(new Error('server exited while starting')); return; }
      const s = net.connect(port, '127.0.0.1');
      s.once('connect', () => { s.destroy(); resolve(); });
      s.once('error', () => {
        s.destroy();
        if (Date.now() - t0 > timeoutMs) reject(new Error('server did not start listening in time'));
        else setTimeout(attempt, 150);
      });
    };
    attempt();
  });
}

class PersistentHostPool {
  /**
   * @param {object} [o]  every field is an injection point for tests
   */
  constructor(o = {}) {
    this.backend = o.backend || 'addon';
    this.createAddonHost = o.createAddonHost || ((a) => addonBackend.createWorkerHost({ ...a, timeoutMs: o.startTimeoutMs || START_TIMEOUT_MS, decodeTimeoutMs: this.callTimeoutMs }));
    this.enabled = o.enabled !== undefined ? !!o.enabled : process.env.MVP_PERSISTENT_HOST !== '0';
    this.spawnImpl = o.spawnImpl || spawn;
    this.WebSocketImpl = o.WebSocketImpl || globalThis.WebSocket;
    this.waitListening = o.waitListening || ((port, isDead) => defaultWaitListening(port, o.startTimeoutMs || START_TIMEOUT_MS, isDead));
    this.pickPort = o.pickPort || defaultPickPort;
    this.log = o.log || appLog;
    this.cooldownMs = o.cooldownMs !== undefined ? o.cooldownMs : COOLDOWN_MS;
    this.callTimeoutMs = o.callTimeoutMs || CALL_TIMEOUT_MS;
    this.logFile = o.logFile || os.devnull;
    this._fixedServer = 'serverPath' in o;
    this._serverPath = o.serverPath;
    this.host = null;          // {key, child, port, dead}
    this._starting = null;     // {key, promise}
    this._chain = Promise.resolve();
    this._failedUntil = new Map();
    this._lastFallback = new Map(); // modelId -> reason of the latest spawn-per-call fallback
  }

  /** @returns {Promise<{success: boolean, text: string, processingTime?: number, persistent?: boolean, fallback?: boolean, error?: string}>} */
  transcribe(audioPath, ctx = {}) {
    // One call at a time: a dictation is never concurrent with another.
    const run = this._chain.then(() => this._transcribe(audioPath, ctx), () => this._transcribe(audioPath, ctx))
      .then((r) => {
        // Remember why a call fell back, so the row state can say so (never the text).
        if (ctx.modelId) { if (r && r.fallback) this._lastFallback.set(ctx.modelId, r.error || 'unknown'); else if (r && r.success) this._lastFallback.delete(ctx.modelId); }
        return r;
      });
    this._chain = run.catch(() => {});
    return run;
  }

  /**
   * What the row state shows: is this model served from the resident host, and if not, why not.
   * `backoffSeconds` is the rest of the cooldown after a failure (0 = none).
   * @returns {{persistent: boolean, backend: string, fallbackReason: string|null, backoffSeconds: number}}
   */
  stateFor(modelId) {
    const until = this._failedUntil.get(modelId) || 0;
    const backoffSeconds = Math.max(0, Math.ceil((until - Date.now()) / 1000));
    const resident = !!(this.host && this.host.key === modelId && !this.host.dead);
    let fallbackReason = this._lastFallback.get(modelId) || null;
    if (!fallbackReason && !resident && !this.enabled) fallbackReason = 'persistent host is off';
    return { persistent: resident, backend: this.backend, fallbackReason, backoffSeconds };
  }

  async _transcribe(audioPath, ctx) {
    const t0 = Date.now();
    try {
      if (!this.enabled) return decline('persistent host is off');
      if (this.backend !== 'addon' && !this.WebSocketImpl) return decline('no WebSocket client in this runtime');
      if (DECLINED_LOADERS.has(ctx.loaderName)) return decline(`loader ${ctx.loaderName} has no audio server`);
      if (this.backend === 'addon') return await this._transcribeAddon(audioPath, ctx, t0);
      const serverPath = this._fixedServer ? this._serverPath : wire.serverPathFor(ctx.binaryPath);
      if (!serverPath) return decline('the websocket server is not installed beside the sherpa executable');
      const key = ctx.modelId;
      const until = this._failedUntil.get(key) || 0;
      if (Date.now() < until) return decline('persistent host backing off after a failure');

      let wav;
      try { wav = wire.decodeWav16(fs.readFileSync(audioPath)); } catch (err) { return decline(`audio not readable by the host: ${err.message}`); }

      let host;
      try { host = await this._ensure(key, serverPath, ctx); } catch (err) {
        this._fail(key, `start failed: ${err.message}`);
        return decline(`persistent host start failed: ${err.message}`);
      }
      let text;
      try { text = await this._call(host.port, wire.buildFrame(wav.samples, wav.sampleRate)); } catch (err) {
        this._fail(key, `call failed: ${err.message}`);
        return decline(`persistent host call failed: ${err.message}`);
      }
      const ms = Date.now() - t0;
      this.log(`PersistentHost: ok model=${key} time=${ms}ms chars=${text.length}`);
      return { success: true, text, processingTime: ms, persistent: true };
    } catch (err) {
      return decline(`persistent host error: ${err.message}`);
    }
  }

  async _transcribeAddon(audioPath, ctx, t0) {
    const key = ctx.modelId;
    if (Date.now() < (this._failedUntil.get(key) || 0)) return decline('persistent host backing off after a failure');
    const cfg = addonBackend.configFromArgs(ctx.args);
    if (!cfg.ok) return decline(cfg.error);
    let wav;
    try { wav = wire.decodeWav16(fs.readFileSync(audioPath)); } catch (err) { return decline(`audio not readable by the host: ${err.message}`); }
    let host;
    try { host = await this._ensureAddon(key, cfg.config); } catch (err) {
      this._fail(key, `start failed: ${err.message}`);
      return decline(`persistent host start failed: ${err.message}`);
    }
    let text;
    try { text = await host.impl.decode(wav.samples, wav.sampleRate); } catch (err) {
      this._fail(key, `call failed: ${err.message}`);
      return decline(`persistent host call failed: ${err.message}`);
    }
    const ms = Date.now() - t0;
    this.log(`PersistentHost: ok model=${key} time=${ms}ms chars=${text.length}`);
    return { success: true, text, processingTime: ms, persistent: true };
  }

  async _ensureAddon(key, config) {
    if (this.host && this.host.key === key && !this.host.dead) return this.host;
    if (this._starting && this._starting.key === key) return this._starting.promise;
    await this._stopHost();
    const promise = (async () => {
      const t0 = Date.now();
      this.log(`PersistentHost: loading ${key} (addon)`);
      const impl = await this.createAddonHost({ config });
      const host = { key, impl, addon: true, dead: false };
      this.host = host;
      this.log(`PersistentHost: ready model=${key} load=${Date.now() - t0}ms`);
      return host;
    })();
    this._starting = { key, promise };
    try { return await promise; } finally { this._starting = null; }
  }

  /** Start (or reuse) the resident server for `key`; a different key stops the old one first. */
  async _ensure(key, serverPath, ctx) {
    if (this.host && this.host.key === key && !this.host.dead) return this.host;
    if (this._starting && this._starting.key === key) return this._starting.promise;
    await this._stopHost();
    const promise = this._start(key, serverPath, ctx);
    this._starting = { key, promise };
    try { return await promise; } finally { this._starting = null; }
  }

  async _start(key, serverPath, ctx) {
    const port = await this.pickPort();
    const args = wire.serverArgs(ctx.args, { port, logFile: this.logFile });
    const t0 = Date.now();
    this.log(`PersistentHost: starting server for ${key} on port ${port}`);
    const env = { ...process.env, PATH: path.dirname(path.resolve(serverPath)) + path.delimiter + (process.env.PATH || '') };
    const spawnImpl = ctx.spawnImpl || this.spawnImpl;
    const child = trackChild(spawnImpl(path.resolve(serverPath), args, { env, cwd: ctx.cwd || path.dirname(path.resolve(serverPath)), windowsHide: true }));
    const host = { key, child, port, dead: false };
    for (const s of [child.stdout, child.stderr]) { if (s) { if (s.setEncoding) s.setEncoding('utf8'); s.on('data', () => {}); } }
    child.once('close', () => { host.dead = true; if (this.host === host) { this.host = null; this._fail(key, 'server exited'); } });
    child.once('error', () => { host.dead = true; });
    this.host = host;
    try {
      await this.waitListening(port, () => host.dead);
    } catch (err) {
      await this._stopHost();
      throw err;
    }
    this.log(`PersistentHost: ready model=${key} load=${Date.now() - t0}ms`);
    return host;
  }

  _call(port, frame) {
    return new Promise((resolve, reject) => {
      let done = false;
      const ws = new this.WebSocketImpl(`ws://127.0.0.1:${port}`);
      if ('binaryType' in ws) ws.binaryType = 'arraybuffer';
      const finish = (err, text) => {
        if (done) return; done = true; clearTimeout(timer);
        try { ws.send('Done'); } catch (_e) { /* closing anyway */ }
        try { ws.close(); } catch (_e) { /* closing anyway */ }
        if (err) reject(err); else resolve(text);
      };
      const timer = setTimeout(() => finish(new Error('timed out')), this.callTimeoutMs);
      ws.onopen = () => { try { ws.send(frame); } catch (err) { finish(err); } };
      ws.onerror = (e) => finish(new Error((e && e.message) || 'websocket error'));
      ws.onclose = () => finish(new Error('connection closed before a result'));
      ws.onmessage = (m) => {
        try {
          const parsed = JSON.parse(String(m.data));
          if (typeof parsed.text !== 'string') throw new Error('reply had no text');
          finish(null, parsed.text.trim());
        } catch (err) { finish(new Error(`unreadable reply: ${err.message}`)); }
      };
    });
  }

  _fail(key, why) {
    this.log(`PersistentHost: ${why} (model=${key}); persistent=false, using spawn-per-call for ${Math.round(this.cooldownMs / 1000)}s`);
    this._failedUntil.set(key, Date.now() + this.cooldownMs);
    this._lastFallback.set(key, why);
    this._stopHost();
  }

  async _stopHost() {
    const h = this.host; this.host = null;
    if (!h) return;
    h.dead = true;
    if (h.addon) { try { await h.impl.dispose(); } catch (_e) { /* gone already */ } return; }
    await new Promise((resolve) => {
      const t = setTimeout(resolve, 2000);
      h.child.once('close', () => { clearTimeout(t); resolve(); });
      try { h.child.kill(); } catch (_e) { clearTimeout(t); resolve(); }
    });
  }

  /** Start the server for a model ahead of its first dictation. Never throws; resolves true when resident. */
  async prewarm(ctx) {
    try {
      if (!this.enabled || DECLINED_LOADERS.has(ctx.loaderName)) return false;
      if (this.backend === 'addon') {
        const cfg = addonBackend.configFromArgs(ctx.args);
        if (!cfg.ok || Date.now() < (this._failedUntil.get(ctx.modelId) || 0)) return false;
        await this._ensureAddon(ctx.modelId, cfg.config);
        return true;
      }
      const serverPath = this._fixedServer ? this._serverPath : wire.serverPathFor(ctx.binaryPath);
      if (!serverPath || Date.now() < (this._failedUntil.get(ctx.modelId) || 0)) return false;
      await this._ensure(ctx.modelId, serverPath, ctx);
      return true;
    } catch (err) {
      this._fail(ctx.modelId, `prewarm failed: ${err.message}`);
      return false;
    }
  }

  async dispose() { await this._stopHost(); }
}

module.exports = { PersistentHostPool, ...wire };
