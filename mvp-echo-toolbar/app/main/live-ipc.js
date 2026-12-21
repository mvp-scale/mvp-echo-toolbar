/**
 * Main-process side of live transcribe (plan section 3c): the IPC handlers.
 * The shortcut itself is registered in main-simple.js through the same path as
 * Ctrl+Alt+Z (lifecycle.js `registerShortcut`, `verifyHotkey`, press receipts).
 *
 * ── API CONTRACT (mirrored in /tmp/live-api.md for the renderer, WP8c) ─────────
 * Preload, `window.electronAPI`:
 *   onLiveShortcutToggle(cb)     main -> capture window. Channel `live-shortcut-toggle`, payload
 *                                a press id. Preload acks `capture:toggle-received` first (as for
 *                                onGlobalShortcutToggle), then calls cb(event). Returns unsubscribe.
 *   liveTranscribeChunk(buf, opts)   capture -> main. Channel `live:transcribe-chunk`.
 *       buf   ArrayBuffer (or Float32Array) of 32-bit float mono PCM at 16 kHz, 1..610 s.
 *       opts  {model?: string, language?: string, seq?: integer, rate?: 16000}
 *       -> {success: true,  text: string, processingTime: number}
 *        | {success: false, text: '', processingTime: number, error: string, code?: string, terminal: boolean}
 *       terminal === true: stop the session and show `error` (codes: loader-unavailable,
 *       model-unavailable, not-installed, damaged, live-unsupported, not-configured, bad-input).
 *       terminal === false: that chunk failed (transport, timeout, run); mark a gap and carry on.
 *       Only for the CPU sidecar and remote models. WebGPU is renderer-side: main refuses it
 *       with code `live-unsupported`. A model that cannot stream is refused the same way.
 *   liveSupport(modelId?)        capture -> main. Channel `live:support`. For a WebGPU model only `mode` matters
 *                                (`timestamps` when its loader has wordTimestamps, else `text`).
 *       -> {success: true, supported: boolean, mode: 'timestamps'|'text'|'none', engine: string,
 *           code?: string, reason?: string}
 *   liveUpdate(v)                capture -> main. Channel `live:update`.
 *       v = {active: boolean, committed: string, tentative: string, seq: integer}  -> {success}
 *       First `active: true` of a session shows the popup WITHOUT focus (showInactive) and
 *       suspends its hide-on-blur; `active: false` resumes it. Forwarded to the popup as
 *       `live:partial`. Text is never logged.
 *   onLivePartial(cb)            main -> popup. Channel `live:partial`, payload = v above. Returns unsubscribe.
 *   getLiveHotkeyStatus()        popup -> main. Channel `hotkey:get-live-status`
 *       -> {label: string, registered: boolean, reason: string|null}
 *       (`hotkey:get-status` is unchanged.) Also on the `electron.ipcRenderer` allowlist.
 *   onLiveShortcutStop(cb)       main -> capture window. Channel `live-shortcut-stop`, no payload, no receipt. End the live
 *                                session now, from any phase, and release the mic. Idempotent. Sent by the live hotkey
 *                                whenever a live session exists (one press always stops) and when typing cannot continue.
 * Clipboard on stop reuses `copy-to-clipboard` and `webgpu:store-transcription`: no new channel.
 * ───────────────────────────────────────────────────────────────────────────────
 *
 * Rules: structured `{success, ...}` answers, never a throw; inputs validated; dictated
 * text never reaches the log (sizes and counts only); a chunk never touches the
 * last-transcription record.
 */

const { engineForModel } = require('../stt/engine-state');
const { emitFor } = require('./live-type/terminals');

const SAMPLE_RATE = 16000;
/** Same ceiling as batch dictation (590 s auto-stop) plus slack. */
const MAX_CHUNK_S = 610;
const MAX_TEXT_CHARS = 500000;
const MAX_ID_LENGTH = 200;

/** A failure with one of these codes will not get better on the next chunk. */
const TERMINAL_CODES = new Set([
  'loader-unavailable', 'model-unavailable', 'not-installed', 'damaged',
  'live-unsupported', 'not-configured', 'bad-input',
]);

const CHANNELS = Object.freeze({
  TRANSCRIBE_CHUNK: 'live:transcribe-chunk',
  UPDATE: 'live:update',
  SUPPORT: 'live:support',
  PARTIAL: 'live:partial',
  TOGGLE: 'live-shortcut-toggle',
  STOP: 'live-shortcut-stop',
  HOTKEY_STATUS: 'hotkey:get-live-status',
});

const errText = (e) => (e && e.message) || String(e);

/** The samples of a chunk, or an error. Accepts an ArrayBuffer or a Float32Array only. */
function toFloat32(buf) {
  if (buf instanceof Float32Array) return { pcm: buf };
  if (buf instanceof ArrayBuffer) {
    if (buf.byteLength % 4 !== 0) return { error: 'live chunk: not 32-bit float PCM (length is not a multiple of 4)' };
    return { pcm: new Float32Array(buf) };
  }
  return { error: 'live chunk: expected an ArrayBuffer of 32-bit float PCM' };
}

/** @returns {{ok: true, pcm: Float32Array, options: object} | {ok: false, error: string}} */
function validateChunk(buf, opts) {
  const { pcm, error } = toFloat32(buf);
  if (error) return { ok: false, error };
  if (pcm.length === 0) return { ok: false, error: 'live chunk: no audio' };
  if (pcm.length > MAX_CHUNK_S * SAMPLE_RATE) return { ok: false, error: `live chunk: longer than ${MAX_CHUNK_S} s` };
  const o = opts === undefined || opts === null ? {} : opts;
  if (typeof o !== 'object' || Array.isArray(o)) return { ok: false, error: 'live chunk: options must be an object' };
  if (o.rate !== undefined && o.rate !== SAMPLE_RATE) {
    return { ok: false, error: `live chunk: the sample rate must be ${SAMPLE_RATE} Hz` };
  }
  if (o.model !== undefined && (typeof o.model !== 'string' || !o.model || o.model.length > MAX_ID_LENGTH)) {
    return { ok: false, error: 'live chunk: model must be a model id' };
  }
  if (o.language !== undefined && (typeof o.language !== 'string' || o.language.length > 32)) {
    return { ok: false, error: 'live chunk: language must be a language code' };
  }
  if (o.seq !== undefined && !(Number.isInteger(o.seq) && o.seq >= 0)) {
    return { ok: false, error: 'live chunk: seq must be a non-negative integer' };
  }
  return { ok: true, pcm, options: { model: o.model, language: o.language, seq: o.seq } };
}

/** `{active, committed, tentative, seq}` or null. */
function validateUpdate(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  if (typeof data.active !== 'boolean') return null;
  const committed = data.committed === undefined ? '' : data.committed;
  const tentative = data.tentative === undefined ? '' : data.tentative;
  if (typeof committed !== 'string' || typeof tentative !== 'string') return null;
  if (committed.length > MAX_TEXT_CHARS || tentative.length > MAX_TEXT_CHARS) return null;
  const seq = data.seq === undefined ? 0 : data.seq;
  if (!Number.isInteger(seq) || seq < 0) return null;
  return { active: data.active, committed, tentative, seq };
}

/**
 * @param {object} deps
 * @param {object}   deps.engine           EngineManager (or a stand-in): `processPcm`, `state`
 * @param {object}   [deps.registry]       default: the shipped registry (`get(id)`)
 * @param {Function} [deps.loadability]    (row) -> {ok, code?, reason?}; default: the registry's, record ignored
 * @param {Function} deps.ensurePopup      async () -> {ok: true, created?: boolean} | {ok: false, reason}
 * @param {Function} deps.showPopupInactive  () shows the popup without focus
 * @param {Function} deps.sendToPopup      (channel, payload)
 * @param {Function} [deps.setLiveActive]  (boolean) suspends / resumes the popup's hide-on-blur
 * @param {Function} [deps.isQuitting]
 * @param {Function} [deps.onLiveUpdate]   (validatedUpdate) called after validation; errors swallowed, text never logged
 * @param {Function} [deps.foreground]       () -> the foreground window info (the injector's), may be async
 * @param {Function} [deps.previewEnabled]   () -> false: the popup does not show itself during live typing
 * @param {Function} [deps.log]
 */
function createLiveIpc(deps) {
  const {
    engine,
    registry = require('../stt/model-registry'),
    ensurePopup,
    showPopupInactive,
    sendToPopup,
    setLiveActive = () => {},
    isQuitting = () => false,
    onLiveUpdate = null,
    foreground = () => null,
    previewEnabled = () => true,
    log = () => {},
  } = deps;
  if (!engine) throw new Error('createLiveIpc: engine is required');

  const rowLoadability = deps.loadability || ((row) => {
    try {
      return require('../stt/model-registry').loadability(row, { installed: true });
    } catch (_e) { return { ok: true }; }
  });

  let sessionOpen = false;
  /** Whether this live session may show the popup (read once, at its start); null between sessions. */
  let preview = null;
  let chunksInFlight = 0;

  /**
   * Can this model be asked for live chunks over IPC?
   * WebGPU models run in the capture window (not here); a row that declares
   * `live: 'none'` cannot stream; a stub loader or unavailable row says why.
   */
  function support(modelId) {
    const id = modelId || (engine.state && engine.state.modelId) || null;
    const group = id ? engineForModel(id) : (engine.state && engine.state.engine) || 'local';
    if (group === 'webgpu') {
      // The mode is still answered: the capture window overlaps chunks only for a loader with word timestamps.
      const loader = registry.get(id)?.loader;
      const timed = require('../stt/model-registry').LOADERS[loader]?.wordTimestamps === true;
      return { supported: false, mode: timed ? 'timestamps' : 'text', engine: 'webgpu', code: 'live-unsupported',
        reason: 'This model runs in the capture window; main only relays its state.' };
    }
    const row = id && registry && typeof registry.get === 'function' ? registry.get(id) : null;
    if (row && row.live === 'none') {
      return { supported: false, mode: 'none', engine: group, code: 'live-unsupported',
        reason: 'This model cannot transcribe in short pieces.' };
    }
    if (row) {
      const can = rowLoadability(row);
      if (can && can.ok === false && ['loader-unavailable', 'model-unavailable'].includes(can.code)) {
        return { supported: false, mode: 'none', engine: group, code: can.code, reason: can.reason || 'Unavailable.' };
      }
    }
    const mode = row && (row.live === 'timestamps' || row.live === 'text') ? row.live : 'text';
    return { supported: true, mode, engine: group };
  }

  async function transcribeChunk(_event, buf, opts) {
    const started = Date.now();
    const refuse = (error, code) => ({
      success: false, text: '', processingTime: Date.now() - started, error, ...(code ? { code } : {}),
      terminal: code ? TERMINAL_CODES.has(code) : false,
    });
    if (isQuitting()) return refuse('app is quitting');
    const v = validateChunk(buf, opts);
    if (!v.ok) return refuse(v.error, 'bad-input');

    const can = support(v.options.model);
    if (!can.supported) return refuse(can.reason, can.code);

    chunksInFlight++;
    try {
      const r = await engine.processPcm(v.pcm, v.options);
      if (r && r.success) {
        return { success: true, text: typeof r.text === 'string' ? r.text : '', processingTime: r.processingTime ?? Date.now() - started };
      }
      const code = r && typeof r.code === 'string' ? r.code : undefined;
      return {
        success: false, text: '', processingTime: (r && r.processingTime) || Date.now() - started,
        error: (r && r.error) || 'live chunk failed', ...(code ? { code } : {}),
        terminal: code ? TERMINAL_CODES.has(code) : false,
      };
    } catch (e) {
      // processPcm does not throw; this is for a stand-in that does.
      log(`Live: chunk ${v.options.seq ?? '?'} failed: ${errText(e)}`);
      return refuse(errText(e));
    } finally {
      chunksInFlight--;
    }
  }

  async function update(_event, data) {
    if (isQuitting()) return { success: false, error: 'app is quitting' };
    const v = validateUpdate(data);
    if (!v) return { success: false, error: 'invalid live update' };
    if (onLiveUpdate) {
      try { Promise.resolve(onLiveUpdate(v)).catch(() => {}); } catch (_e) { /* typing is best-effort */ }
    }

    if (v.active && preview === null) preview = previewEnabled() !== false;
    if (!v.active) preview = null;
    if (v.active && preview) {
      const first = !sessionOpen;
      if (first) {
        sessionOpen = true;
        setLiveActive(true);
        log('Live: session started');
      }
      // Every active update: a popup that was closed mid-session is rebuilt.
      const ready = await ensurePopup();
      if (!ready || !ready.ok) {
        if (first) { sessionOpen = false; setLiveActive(false); }
        const reason = (ready && ready.reason) || 'popup unavailable';
        log(`Live: popup unavailable (${reason})`);
        return { success: false, error: reason };
      }
      if (first || ready.created) {
        try { showPopupInactive(); } catch (e) { log(`Live: could not show the popup: ${errText(e)}`); }
      }
    } else if (!v.active && sessionOpen) {
      sessionOpen = false;
      setLiveActive(false);
      log('Live: session ended');
    }

    try { sendToPopup(CHANNELS.PARTIAL, v); } catch (_e) { /* popup going away */ }
    return { success: true };
  }

  /** The registry's answer about how a model decodes (one code path: registry.capabilitiesFor). Pure: no I/O. */
  function capabilitiesOf(id) {
    const shipped = require('../stt/model-registry');
    return (registry && typeof registry.capabilitiesFor === 'function' ? registry : shipped).capabilitiesFor(id);
  }

  const validId = (modelId) => modelId === undefined || modelId === null || (typeof modelId === 'string' && modelId.length <= MAX_ID_LENGTH);

  /** Live: can this model run live, how it streams, how to emit. Waits on the foreground-window lookup (live only). */
  async function supportHandler(_event, modelId) {
    if (!validId(modelId)) return { success: false, error: 'invalid model id' };
    const can = support(modelId || undefined);
    const id = modelId || (engine.state && engine.state.modelId) || null;
    let emit = 'balanced';
    try { emit = emitFor(await foreground()); } catch (_e) { /* unreadable: not known to be a terminal */ }
    return { success: true, ...can, emit, streaming: capabilitiesOf(id).streaming };
  }

  /** Recorded: how this model decodes a recording. Registry data only; never waits on anything else. */
  async function recordedCapabilitiesHandler(_event, modelId) {
    if (typeof modelId !== 'string' || !modelId || modelId.length > MAX_ID_LENGTH) return { success: false, error: 'invalid model id' };
    return { success: true, ...capabilitiesOf(modelId) };
  }

  /** The capture window was lost: whatever session it held is over. */
  function reset() {
    preview = null;
    if (sessionOpen) { sessionOpen = false; setLiveActive(false); }
  }

  function register(ipcMain) {
    ipcMain.handle('live:transcribe-chunk', transcribeChunk);
    ipcMain.handle('live:update', update);
    ipcMain.handle('live:support', supportHandler);
    ipcMain.handle('recorded:capabilities', recordedCapabilitiesHandler);
  }

  return { register, support, transcribeChunk, update, reset, inFlight: () => chunksInFlight };
}

module.exports = { createLiveIpc, validateChunk, validateUpdate, TERMINAL_CODES, CHANNELS, SAMPLE_RATE, MAX_CHUNK_S };
