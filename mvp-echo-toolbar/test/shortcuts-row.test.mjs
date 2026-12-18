/** WP8c — the read-only Shortcuts row in Settings: both keys, and whether each registered. */
import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert';
import { fakeWindow, mount, settle } from '../testkit/ui-harness.mjs';

fakeWindow({ api: {} });
const { default: ShortcutsRow, chipFor } = await import('../app/renderer/app/components/ShortcutsRow.tsx');
const { default: SettingsPanel } = await import('../app/renderer/app/components/SettingsPanel.tsx');
const { row, fakeModelBridge } = await import('./model-picker-fixtures.mjs');

const mounted = [];
afterEach(() => { while (mounted.length) mounted.pop().unmount(); });

async function render(Component, { ipc = {}, api = {} } = {}) {
  const page = fakeWindow({ ipc, api: { getLastTranscription: async () => null, ...api } });
  page.window.electron.model = fakeModelBridge([row('local-fixture', { label: 'CPU English', state: 'installed', selected: true })]);
  const ui = mount(Component);
  mounted.push(ui);
  await settle();
  return { ui, page };
}
const line = (ui, name) => ui.text(ui.one((n) => n.props?.['data-shortcut'] === name, name));

const DICTATE = { label: 'Ctrl+Alt+Z', registered: true, reason: null };
const LIVE = { label: 'Ctrl+Alt+X', registered: true, reason: null };

describe('ShortcutsRow', () => {
  test('shows both shortcuts and that each is working', async () => {
    const { ui } = await render(ShortcutsRow, { ipc: { 'hotkey:get-status': () => DICTATE, 'hotkey:get-live-status': () => LIVE } });
    assert.match(line(ui, 'Dictate'), /Ctrl\+Alt\+Z.*Working/);
    assert.match(line(ui, 'Live'), /Ctrl\+Alt\+X.*Working/);
  });

  test('says which key is not working, and keeps the other as it is', async () => {
    const { ui } = await render(ShortcutsRow, {
      ipc: { 'hotkey:get-status': () => DICTATE, 'hotkey:get-live-status': () => ({ ...LIVE, registered: false }) },
    });
    assert.match(line(ui, 'Live'), /Not working \(another app may be using it\)/);
    assert.match(line(ui, 'Dictate'), /Working/);
  });

  test('a key that is off on purpose says why, and is not called broken', async () => {
    const { ui } = await render(ShortcutsRow, {
      ipc: { 'hotkey:get-status': () => DICTATE, 'hotkey:get-live-status': () => ({ ...LIVE, registered: false, reason: 'Off: same as the dictation hotkey' }) },
    });
    assert.match(line(ui, 'Live'), /Off: same as the dictation hotkey/);
    assert.doesNotMatch(line(ui, 'Live'), /Not working/);
  });

  test('uses the preload call for live status when there is one', async () => {
    const { ui } = await render(ShortcutsRow, {
      ipc: { 'hotkey:get-status': () => DICTATE },
      api: { getLiveHotkeyStatus: async () => LIVE },
    });
    assert.match(line(ui, 'Live'), /Working/);
  });

  test('is read-only: no inputs, and it says where the keys are changed', async () => {
    const { ui } = await render(ShortcutsRow, { ipc: { 'hotkey:get-status': () => DICTATE, 'hotkey:get-live-status': () => LIVE } });
    assert.strictEqual(ui.all((n) => n.tag === 'input' || n.tag === 'button').length, 0);
    assert.match(ui.text(), /app-config\.json, then restart/);
  });

  test('an unanswered or failing status shows no chip instead of a wrong one', async () => {
    const { ui } = await render(ShortcutsRow, { ipc: { 'hotkey:get-status': () => { throw new Error('x'); }, 'hotkey:get-live-status': () => undefined } });
    assert.doesNotMatch(ui.text(), /Working|Not working|Off/);
    assert.strictEqual(chipFor(null), null);
  });

  test('the Settings panel mounts it', async () => {
    const { ui } = await render(SettingsPanel, {
      ipc: { 'app-config:get': () => ({}), 'hotkey:get-status': () => DICTATE, 'hotkey:get-live-status': () => LIVE },
    });
    assert.match(line(ui, 'Live'), /Ctrl\+Alt\+X.*Working/);
  });
});

describe('LiveTypingSettings', () => {
  test('shows the saved settings and saves a marker change through the preload call', async () => {
    const saved = [];
    const S = { success: true, liveShortcut: 'CommandOrControl+Alt+X', label: 'Ctrl+Alt+X', enabled: true, markerMode: 'auto' };
    const { default: LiveTypingSettings } = await import('../app/renderer/app/components/LiveTypingSettings.tsx');
    const { ui } = await render(LiveTypingSettings, {
      api: { getLiveSettings: async () => S, setLiveSettings: async (u) => { saved.push(u); return { ...S, ...(u.markerMode ? { markerMode: u.markerMode } : {}) }; } },
    });
    assert.match(ui.text(), /Type into the focused app/);
    const sel = ui.one((n) => n.props?.['data-field'] === 'markerMode', 'marker select');
    sel.props.onChange({ target: { value: 'ascii' } });
    await settle();
    assert.deepStrictEqual(saved, [{ markerMode: 'ascii' }]);
  });
});
