/** Lane H: live hotkey migration, typing config keys, and the live-settings IPC (all with fakes). */
const { test, describe } = require('node:test');
const assert = require('node:assert');
const { sanitizeAppConfig, migrateLiveShortcut, OLD_DEFAULT_LIVE_SHORTCUT } = require('../app/main/lifecycle');
const { createLiveSettingsIpc, validAccelerator } = require('../app/main/live-settings-ipc');

const NEW = 'CommandOrControl+Alt+X';
const defaults = { shortcut: 'CommandOrControl+Alt+Z', liveShortcut: NEW };

describe('migration of the live hotkey', () => {
  test('a stored old default (any spelling) moves to the new default once, and records it', () => {
    for (const old of [OLD_DEFAULT_LIVE_SHORTCUT, 'ctrl+alt+shift+z', 'CmdOrCtrl+Shift+Alt+Z']) {
      const { config, liveShortcutMigrated } = sanitizeAppConfig({ liveShortcut: old }, defaults);
      assert.deepStrictEqual([config.liveShortcut, config.liveShortcutMigrated, liveShortcutMigrated], [NEW, true, true]);
    }
  });
  test('a key the user chose is never touched', () => {
    const { config, liveShortcutMigrated } = sanitizeAppConfig({ liveShortcut: 'Ctrl+Alt+Y' }, defaults);
    assert.deepStrictEqual([config.liveShortcut, liveShortcutMigrated], ['Ctrl+Alt+Y', false]);
  });
  test('once recorded, the old key chosen again stays', () => {
    const { config } = sanitizeAppConfig({ liveShortcut: OLD_DEFAULT_LIVE_SHORTCUT, liveShortcutMigrated: true }, defaults);
    assert.strictEqual(config.liveShortcut, OLD_DEFAULT_LIVE_SHORTCUT);
  });
  test('no migration when the caller still defaults to the old key, and the pure helper agrees', () => {
    const { config } = sanitizeAppConfig({ liveShortcut: OLD_DEFAULT_LIVE_SHORTCUT }, { ...defaults, liveShortcut: OLD_DEFAULT_LIVE_SHORTCUT });
    assert.strictEqual(config.liveShortcut, OLD_DEFAULT_LIVE_SHORTCUT);
    assert.deepStrictEqual(migrateLiveShortcut({ liveShortcut: 'Ctrl+Alt+Y' }, NEW), { liveShortcut: 'Ctrl+Alt+Y', migrated: false });
  });
});

describe('typing config keys', () => {
  test('defaults appear, valid values pass, bad ones fall back', () => {
    const d = sanitizeAppConfig({}, defaults).config;
    assert.deepStrictEqual([d.liveTypingEnabled, d.liveMarkerMode, d.liveInjectMode, d.liveMarkerPolicyOverrides], [true, 'off', 'auto', {}]); // marker OFF by default
    assert.strictEqual(sanitizeAppConfig({ liveMarkerMode: 'auto' }, defaults).config.liveMarkerMode, 'auto', 'a pre-3.2.5 value is kept and read as off');
    const ok = sanitizeAppConfig({ liveTypingEnabled: false, liveMarkerMode: 'ascii' }, defaults).config;
    assert.deepStrictEqual([ok.liveTypingEnabled, ok.liveMarkerMode], [false, 'ascii']);
    const bad = sanitizeAppConfig({ liveTypingEnabled: 'yes', liveMarkerMode: 'fancy' }, { ...defaults, liveTypingEnabled: true, liveMarkerMode: 'off' });
    assert.deepStrictEqual([bad.config.liveTypingEnabled, bad.config.liveMarkerMode, bad.invalid.sort()], [true, 'off', ['liveMarkerMode', 'liveTypingEnabled']]);
  });
});

function harness(over = {}) {
  const config = { shortcut: 'CommandOrControl+Alt+Z', liveShortcut: NEW, liveTypingEnabled: true, liveMarkerMode: 'off', ...over.config };
  const saved = []; const registered = [];
  const ipc = createLiveSettingsIpc({
    getConfig: () => config,
    saveConfig: async (u) => { saved.push(u); Object.assign(config, u); return { success: true }; },
    reRegisterLiveHotkey: over.reRegister || (async (a) => { registered.push(a); return { registered: true, accelerator: a, rejected: null }; }),
  });
  return { ipc, config, saved, registered };
}

describe('live-settings ipc', () => {
  test('get returns the settings', async () => {
    const { ipc } = harness();
    assert.deepStrictEqual(await ipc.get(), { success: true, liveShortcut: NEW, label: 'Ctrl+Alt+X', enabled: true, markerMode: 'off', injectMode: 'auto', markerPolicyOverrides: {}, registered: true, reason: null });
  });
  test('a new key is registered, saved, and marked as chosen', async () => {
    const { ipc, saved, registered } = harness();
    const r = await ipc.set(null, { liveShortcut: 'Ctrl+Alt+Y' });
    assert.strictEqual(r.success, true);
    assert.strictEqual(r.label, 'Ctrl+Alt+Y');
    assert.deepStrictEqual(registered, ['Ctrl+Alt+Y']);
    assert.deepStrictEqual(saved, [{ liveShortcut: 'Ctrl+Alt+Y', liveShortcutMigrated: true }]);
  });
  test('the dictation key and junk are refused and nothing is registered or saved', async () => {
    const { ipc, saved, registered } = harness();
    for (const bad of ['ctrl+alt+z', 'X', 'Ctrl+Alt', '', 7, 'Ctrl+Alt+X; rm']) {
      const r = await ipc.set(null, { liveShortcut: bad });
      assert.strictEqual(r.success, false, String(bad));
    }
    assert.deepStrictEqual([saved.length, registered.length], [0, 0]);
  });
  test('a key the OS refuses is not saved, and the answer says the old key stays', async () => {
    const { ipc, saved, config } = harness({ reRegister: async (a) => ({ registered: false, accelerator: a, rejected: null }) });
    const r = await ipc.set(null, { liveShortcut: 'Ctrl+Alt+Y' });
    assert.strictEqual(r.success, false);
    assert.match(r.error, /previous key is kept/);
    assert.deepStrictEqual([saved.length, config.liveShortcut], [0, NEW]);
  });
  test('a throwing register is an answer, not a throw', async () => {
    const { ipc } = harness({ reRegister: async () => { throw new Error('boom'); } });
    const r = await ipc.set(null, { liveShortcut: 'Ctrl+Alt+Y' });
    assert.deepStrictEqual([r.success, /boom/.test(r.error)], [false, true]);
  });
  test('marker mode and enabled are validated and saved', async () => {
    const { ipc, saved } = harness();
    assert.strictEqual((await ipc.set(null, { markerMode: 'fancy' })).success, false);
    assert.strictEqual((await ipc.set(null, { enabled: 'yes' })).success, false);
    assert.strictEqual((await ipc.set(null, { nope: 1 })).success, false);
    const r = await ipc.set(null, { markerMode: 'ascii', enabled: false });
    assert.deepStrictEqual([r.success, r.markerMode, r.enabled], [true, 'ascii', false]);
    assert.deepStrictEqual(saved, [{ liveTypingEnabled: false, liveMarkerMode: 'ascii' }]);
  });
  test('inject mode and the per-class marker override map are validated, saved and reported', async () => {
    const { ipc, saved } = harness();
    for (const bad of [{ injectMode: 'clipboard' }, { markerPolicyOverrides: { A: 'wiggle' } }, { markerPolicyOverrides: [] }, { markerPolicyOverrides: { '': 'none' } }, { markerPolicyOverrides: null }]) {
      assert.strictEqual((await ipc.set(null, bad)).success, false, JSON.stringify(bad));
    }
    assert.deepStrictEqual(saved, []);
    const r = await ipc.set(null, { injectMode: 'paste', markerPolicyOverrides: { ConsoleWindowClass: 'animate', 'notepad.exe': 'none' } });
    assert.deepStrictEqual([r.success, r.injectMode, r.markerPolicyOverrides], [true, 'paste', { ConsoleWindowClass: 'animate', 'notepad.exe': 'none' }]);
    assert.deepStrictEqual(saved, [{ liveInjectMode: 'paste', liveMarkerPolicyOverrides: { ConsoleWindowClass: 'animate', 'notepad.exe': 'none' } }]);
    assert.strictEqual((await ipc.get()).injectMode, 'paste');
  });
  test('a legacy stored marker mode "auto" is reported as off', async () => {
    const { ipc } = harness({ config: { liveMarkerMode: 'auto' } });
    assert.strictEqual((await ipc.get()).markerMode, 'off');
  });
  test('setting the key already in use does not re-register', async () => {
    const { ipc, registered } = harness();
    assert.strictEqual((await ipc.set(null, { liveShortcut: 'ctrl+alt+x' })).success, true);
    assert.strictEqual(registered.length, 0);
  });
  test('validAccelerator', () => {
    assert.ok(validAccelerator('Ctrl+Alt+X') && validAccelerator('CommandOrControl+Shift+F9'));
    assert.ok(!validAccelerator('Ctrl+') && !validAccelerator('Ctrl+Alt') && !validAccelerator('Foo+X'));
  });
  test('register wires both channels', () => {
    const { ipc } = harness(); const seen = [];
    ipc.register({ handle: (c) => seen.push(c) });
    assert.deepStrictEqual(seen, ['live:get-settings', 'live:set-settings']);
  });
});
