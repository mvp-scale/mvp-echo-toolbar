/**
 * Live-typing settings: the live hotkey, the marker style, and the on/off switch.
 *
 * Channels (answers are always `{success, ...}`, never a throw):
 *   live:get-settings -> {success, liveShortcut, label, enabled, markerMode, injectMode, markerPolicyOverrides, registered, reason}
 *   live:set-settings({liveShortcut?, enabled?, markerMode?, injectMode?, markerPolicyOverrides?}) -> {success, ...same fields} | {success:false, error}
 *   markerMode: 'off' (default) | 'ascii' | 'braille'. injectMode: 'auto' (by window class) | 'type' | 'paste'.
 *   markerPolicyOverrides: {class or process name: 'animate'|'static'|'none'}, replaces the whole map.
 *
 * Wiring (captain, main-simple.js): see createLiveSettingsIpc deps. The accelerator is
 * validated here (shape, not the same as the dictation key); whether the OS accepts it is
 * reported by `reRegisterLiveHotkey`. A key that cannot be registered is NOT saved.
 */
const { sameAccelerator, shortcutDisplayLabel, LIVE_MARKER_MODES, LIVE_INJECT_MODES, validPolicyOverrides, LIVE_SAME_AS_DICTATE } = require('./lifecycle');

const MAX_ACCELERATOR = 64;
const MODIFIERS = new Set(['commandorcontrol', 'cmdorctrl', 'control', 'ctrl', 'alt', 'option', 'shift', 'super', 'meta']);

/** Pure: is this a plausible Electron accelerator (at least one modifier plus one key)? */
function validAccelerator(value) {
  if (typeof value !== 'string') return false;
  const v = value.trim();
  if (!v || v.length > MAX_ACCELERATOR || /[^\w+\-.,;=`'\[\]\\/]/.test(v)) return false;
  const parts = v.split('+').map((p) => p.trim());
  if (parts.length < 2 || parts.some((p) => !p)) return false;
  const key = parts[parts.length - 1].toLowerCase();
  if (MODIFIERS.has(key)) return false;
  return parts.slice(0, -1).every((m) => MODIFIERS.has(m.toLowerCase()));
}

/**
 * @param {object} deps
 * @param {() => object} deps.getConfig      current merged app config (liveShortcut, shortcut, liveTypingEnabled, liveMarkerMode)
 * @param {(updates: object) => ({success:boolean, error?:string}|Promise<any>)} deps.saveConfig  merge-write into app-config.json
 * @param {(accel: string) => ({registered:boolean, accelerator:string, rejected:string|null}|Promise<any>)} deps.reRegisterLiveHotkey
 *        unregisters the old live key, registers `accel`; on failure it must leave the old key (or none) in place and say so
 * @param {() => string} [deps.getDictateAccelerator]  default: config.shortcut
 * @param {() => ({registered:boolean, reason:string|null}|null)} [deps.getLiveStatus]
 * @param {(msg:string)=>void} [deps.log]
 */
function createLiveSettingsIpc(deps) {
  const { getConfig, saveConfig, reRegisterLiveHotkey, log = () => {} } = deps;
  if (typeof getConfig !== 'function' || typeof saveConfig !== 'function' || typeof reRegisterLiveHotkey !== 'function') {
    throw new Error('createLiveSettingsIpc: getConfig, saveConfig and reRegisterLiveHotkey are required');
  }
  const dictateKey = deps.getDictateAccelerator || (() => (getConfig() || {}).shortcut);
  const liveStatus = deps.getLiveStatus || (() => null);
  let queue = Promise.resolve();

  function snapshot() {
    const c = getConfig() || {};
    const st = liveStatus() || {};
    return {
      success: true,
      liveShortcut: c.liveShortcut,
      label: shortcutDisplayLabel(c.liveShortcut || ''),
      enabled: c.liveTypingEnabled !== false,
      markerMode: LIVE_MARKER_MODES.includes(c.liveMarkerMode) ? c.liveMarkerMode : 'off',
      injectMode: LIVE_INJECT_MODES.includes(c.liveInjectMode) ? c.liveInjectMode : 'auto',
      markerPolicyOverrides: validPolicyOverrides(c.liveMarkerPolicyOverrides) ? { ...c.liveMarkerPolicyOverrides } : {},
      registered: st.registered !== undefined ? !!st.registered : true,
      reason: st.reason || null,
    };
  }

  async function get() {
    try { return snapshot(); } catch (e) { return { success: false, error: (e && e.message) || String(e) }; }
  }

  async function setOnce(updates) {
    if (!updates || typeof updates !== 'object' || Array.isArray(updates)) return { success: false, error: 'updates must be an object' };
    const allowed = ['liveShortcut', 'enabled', 'markerMode', 'injectMode', 'markerPolicyOverrides'];
    const unknown = Object.keys(updates).filter((k) => !allowed.includes(k));
    if (unknown.length) return { success: false, error: `unknown setting: ${unknown.join(', ')}` };
    if ('enabled' in updates && typeof updates.enabled !== 'boolean') return { success: false, error: 'enabled must be true or false' };
    if ('markerMode' in updates && !LIVE_MARKER_MODES.includes(updates.markerMode)) {
      return { success: false, error: `markerMode must be one of ${LIVE_MARKER_MODES.join(', ')}` };
    }
    if ('injectMode' in updates && !LIVE_INJECT_MODES.includes(updates.injectMode)) {
      return { success: false, error: `injectMode must be one of ${LIVE_INJECT_MODES.join(', ')}` };
    }
    if ('markerPolicyOverrides' in updates && !validPolicyOverrides(updates.markerPolicyOverrides)) {
      return { success: false, error: "markerPolicyOverrides must map a window class or process name to 'animate', 'static' or 'none'" };
    }
    const save = {};
    if ('enabled' in updates) save.liveTypingEnabled = updates.enabled;
    if ('markerMode' in updates) save.liveMarkerMode = updates.markerMode;
    if ('injectMode' in updates) save.liveInjectMode = updates.injectMode;
    if ('markerPolicyOverrides' in updates) save.liveMarkerPolicyOverrides = { ...updates.markerPolicyOverrides };

    if ('liveShortcut' in updates) {
      const accel = typeof updates.liveShortcut === 'string' ? updates.liveShortcut.trim() : updates.liveShortcut;
      if (!validAccelerator(accel)) return { success: false, error: 'That is not a valid shortcut. Use modifiers plus a key, for example Ctrl+Alt+X.' };
      if (sameAccelerator(accel, dictateKey())) return { success: false, error: LIVE_SAME_AS_DICTATE.replace(/^Off:\s*/, 'Refused: ') };
      const current = (getConfig() || {}).liveShortcut;
      if (!sameAccelerator(accel, current)) {
        let reg;
        try { reg = await reRegisterLiveHotkey(accel); } catch (e) { reg = { registered: false, accelerator: accel, rejected: (e && e.message) || String(e) }; }
        if (!reg || !reg.registered) {
          log(`Live settings: shortcut ${shortcutDisplayLabel(accel)} not accepted (${(reg && reg.rejected) || 'taken by another app'})`);
          return { success: false, error: `${shortcutDisplayLabel(accel)} could not be registered (${(reg && reg.rejected) || 'another app may be using it'}). The previous key is kept.` };
        }
      }
      save.liveShortcut = accel;
      save.liveShortcutMigrated = true; // a deliberate choice: never migrated again
    }

    if (Object.keys(save).length) {
      const r = await saveConfig(save);
      if (r && r.success === false) return { success: false, error: r.error || 'could not save settings' };
      log(`Live settings saved: ${Object.keys(save).join(', ')}`);
    }
    const out = snapshot();
    // getConfig may be a cached copy: reflect what was just saved.
    if ('liveShortcut' in save) { out.liveShortcut = save.liveShortcut; out.label = shortcutDisplayLabel(save.liveShortcut); out.registered = true; out.reason = null; }
    if ('liveTypingEnabled' in save) out.enabled = save.liveTypingEnabled;
    if ('liveMarkerMode' in save) out.markerMode = save.liveMarkerMode;
    if ('liveInjectMode' in save) out.injectMode = save.liveInjectMode;
    if ('liveMarkerPolicyOverrides' in save) out.markerPolicyOverrides = save.liveMarkerPolicyOverrides;
    return out;
  }

  /** Serialised: two quick saves must not interleave unregister/register. */
  function set(_event, updates) {
    const run = queue.then(() => setOnce(updates)).catch((e) => ({ success: false, error: (e && e.message) || String(e) }));
    queue = run.then(() => {}, () => {});
    return run;
  }

  function register(ipcMain) {
    ipcMain.handle('live:get-settings', get);
    ipcMain.handle('live:set-settings', set);
  }

  return { register, get, set, validAccelerator };
}

module.exports = { createLiveSettingsIpc, validAccelerator };
