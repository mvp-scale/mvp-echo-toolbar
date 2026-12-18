/**
 * Fake hidden capture window: the edge for the WebGPU engine.
 *
 * It stands in for CaptureApp + the inference worker, talking to main only
 * through the same IPC channels the real one uses (`invoke` is the main
 * process's ipcMain handler table):
 *
 *   main -> window   webgpu:init-orchestrator            (today: load the SELECTED model)
 *                    webgpu:load {modelId, jobId}        (switching-plan contract: load THIS model)
 *                    webgpu:dispose-orchestrator
 *   window -> main   model:ensure(variant, modelId)      real model-ipc `ensure`
 *                    webgpu:model-loaded / webgpu:model-ready / webgpu:model-failed
 *
 * On a load it calls the real `model:ensure`, checks the spec against the
 * registry row (encoderUrl/decoderUrl/tokenizerUrl, encoderDataUrl/decoderDataUrl
 * exactly when the row has those keys, `filenames` equal to the upstream names,
 * `filenames.encoder + '.data'` equal to the data file's name), GETs every URL
 * from the REAL loopback server and checks the byte counts, then answers
 * ready. A mismatch is a `model-failed` plus an entry in `specErrors`.
 *
 * Faults per model id (or '*'): 'capability' (model-failed kind capability),
 * 'never' (never answers), plus `holdLoad(id)` to keep a load in flight and
 * `loseDevice()` for a device lost after ready.
 *
 * Like the real window it releases a stale loaded model before loading another
 * (and reports it), loads one model at a time, and makes ONE attempt per request.
 */

const { SENTINEL } = require('./fake-sherpa');

class FakeCaptureWindow {
  /**
   * @param {object} o
   * @param {(channel: string, ...args: any[]) => Promise<any>} o.invoke  main's ipc handler table
   * @param {() => object|null} o.getState  the engine record
   * @param {object} o.registry             scaled registry
   * @param {boolean} [o.f16=true]          which quantisation the "GPU" asks for first
   */
  constructor({ invoke, getState, registry, f16 = true }) {
    this.invoke = invoke;
    this.getState = getState;
    this.registry = registry;
    this.f16 = f16;
    /** What is loaded: {modelId, variant} | null. */
    this.loaded = null;
    this.deviceLost = false;
    /** Every message main sent: [channel, args]. */
    this.received = [];
    /** Every ready/failed report this window sent: {kind, modelId, ...}. */
    this.reports = [];
    this.specErrors = [];
    this.faults = new Map();
    this.holds = new Map();
    this._queue = [];
    this._busy = null;
    this._ack = new Map();
    /** Hook the harness uses to timestamp acknowledgements against broadcasts. */
    this.onAck = () => {};
    this.webContents = {
      send: (channel, ...args) => this._onSend(channel, args),
      executeJavaScript: async () => ({ available: true, adapterName: 'Fake GPU', vendor: 'fake', architecture: '', maxBufferSize: 1 << 30 }),
    };
  }

  isDestroyed() { return false; }

  setFault(modelId, fault) { if (fault) this.faults.set(modelId, fault); else this.faults.delete(modelId); }

  /** Keep the next load of `modelId` in flight until `releaseLoad(modelId)`. */
  holdLoad(modelId) {
    let release;
    this.holds.set(modelId, new Promise((resolve) => { release = resolve; }));
    this.holds.get(modelId).release = release;
  }

  releaseLoad(modelId) {
    const h = this.holds.get(modelId);
    if (h) { h.release(); this.holds.delete(modelId); }
  }

  loseDevice() { this.deviceLost = true; this.loaded = null; }

  _onSend(channel, args) {
    this.received.push([channel, args]);
    if (channel === 'webgpu:init-orchestrator') this.request(null);
    else if (channel === 'webgpu:load') this.request(args[0] && args[0].modelId, args[0] && args[0].jobId);
    else if (channel === 'webgpu:dispose-orchestrator') this._dispose();
  }

  /** `modelId` null = the selected model, read when the request is served. */
  request(modelId, jobId = null) {
    this._queue.push({ modelId: modelId || null, jobId });
    if (!this._busy) {
      this._busy = this._drain().finally(() => { this._busy = null; });
    }
  }

  async idle() {
    for (let i = 0; i < 4; i++) {
      while (this._busy) await this._busy;
      await new Promise((r) => setImmediate(r));
    }
  }

  async _dispose() {
    if (!this.loaded) return;
    this.loaded = null;
    const s = this.getState();
    await this._report('webgpu:model-ready', { ready: false, ...(s ? { modelId: s.modelId } : {}) });
  }

  async _report(channel, payload) {
    this.reports.push({ channel, ...payload });
    try { return await this.invoke(channel, payload); } catch (_e) { return null; }
  }

  async _drain() {
    while (this._queue.length) {
      const req = this._queue.shift();
      const s = this.getState();
      const target = req.modelId || (s && s.engine === 'webgpu' ? s.modelId : null);
      if (target) await this._load(target, req.jobId);
    }
  }

  async _load(target, jobId) {
    if (this.loaded && this.loaded.modelId === target && !this.deviceLost) return; // already loaded: nothing to say
    if (this.loaded) { this.loaded = null; await this._report('webgpu:model-ready', { ready: false, modelId: target }); }
    this.deviceLost = false;

    const fault = this.faults.get(target) || this.faults.get('*') || null;
    if (fault === 'never') return;
    const hold = this.holds.get(target);
    if (hold) await hold;

    const variant = this.f16 ? 'fp16' : 'fp32';
    const res = await this.invoke('model:ensure', variant, target);
    if (!res || !res.success) {
      await this._report('webgpu:model-failed', {
        modelId: target, kind: 'transport', phase: 'fetch', message: (res && res.error) || 'model:ensure failed', code: res && res.code,
      });
      return;
    }
    const problems = await this._checkSpec(target, res);
    if (problems.length) {
      for (const p of problems) this.specErrors.push({ modelId: target, problem: p });
      await this._report('webgpu:model-failed', { modelId: target, kind: 'unknown', phase: 'init', message: `spec: ${problems[0]}` });
      return;
    }
    if (fault === 'capability') {
      await this._report('webgpu:model-failed', { modelId: target, kind: 'capability', phase: 'init', message: 'the GPU device could not run this model' });
      return;
    }
    this.loaded = { modelId: target, variant: res.variant, jobId };
    await this.invoke('webgpu:model-loaded', { variant: res.variant, source: 'disk', modelId: target }).catch(() => {});
    await this._report('webgpu:model-ready', { ready: true, modelId: target });
    this._ack.set(target, true);
    this.onAck(target, jobId);
  }

  /** The spec the real `ensure` built, against what the registry row says. */
  async _checkSpec(target, res) {
    const problems = [];
    const row = this.registry.get(target);
    const files = this.registry.filesFor(target, res.variant) || [];
    const spec = res.spec;
    if (!row || !spec) return ['no spec in the ensure reply'];
    const urls = spec.urls || {};
    for (const f of files) {
      if (!f.key) continue;
      if (!urls[f.key]) problems.push(`spec.urls.${f.key} missing`);
    }
    for (const key of ['encoderDataUrl', 'decoderDataUrl']) {
      if (row.loader !== 'parakeet-js') break;
      const has = files.some((f) => f.key === key);
      if (has !== Boolean(urls[key])) problems.push(`spec.urls.${key} ${has ? 'missing' : 'present but the row has no such file'}`);
    }
    // Only parakeet.js derives external-data paths from `filenames`; the other loaders (whistle-js, cohere,
    // fluid-mini) read every file from its own URL key, so for them the urls are the whole spec check.
    if (row.loader === 'parakeet-js') {
      const nameOf = (key) => (files.find((f) => f.key === key) || {}).name;
      const declared = row.loaderOptions && row.loaderOptions.filenames;
      const filenames = spec.filenames || {};
      const wantEnc = declared ? declared.encoder : nameOf('encoderUrl');
      const wantDec = declared ? declared.decoder : nameOf('decoderUrl');
      if (filenames.encoder !== wantEnc) problems.push(`filenames.encoder ${filenames.encoder} != ${wantEnc}`);
      if (filenames.decoder !== wantDec) problems.push(`filenames.decoder ${filenames.decoder} != ${wantDec}`);
      if (urls.encoderDataUrl && `${filenames.encoder}.data` !== nameOf('encoderDataUrl')) {
        problems.push('the encoder data file is not named <encoder>.data');
      }
      if (urls.decoderDataUrl && `${filenames.decoder}.data` !== nameOf('decoderDataUrl')) {
        problems.push('the decoder data file is not named <decoder>.data');
      }
    }
    for (const f of files) {
      if (!f.key || !urls[f.key]) continue;
      try {
        const r = await fetch(urls[f.key]);
        const body = Buffer.from(await r.arrayBuffer());
        if (!r.ok) problems.push(`GET ${f.key} -> HTTP ${r.status}`);
        else if (body.length !== f.bytes) problems.push(`GET ${f.key} -> ${body.length} bytes, want ${f.bytes}`);
      } catch (e) {
        problems.push(`GET ${f.key} failed: ${e.message}`);
      }
    }
    return problems;
  }

  /** A dictation routed to this window: works only for the loaded model, and only when the record says ready. */
  async transcribe(modelId) {
    const s = this.getState();
    if (this.deviceLost) return { success: false, error: 'the GPU device was lost' };
    if (!this.loaded || this.loaded.modelId !== modelId) return { success: false, error: `GPU model ${modelId} is not loaded` };
    if (!s || s.engine !== 'webgpu' || s.modelId !== modelId || s.status !== 'ready') {
      return { success: false, error: 'GPU model still loading' };
    }
    return { success: true, text: `${SENTINEL} one two three`, model: modelId };
  }
}

module.exports = { FakeCaptureWindow };
