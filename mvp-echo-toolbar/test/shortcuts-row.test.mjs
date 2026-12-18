/** The Help view: the tray signals with their real cues, both shortcuts with their status, the files. */
import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { fakeWindow, mount, settle } from '../testkit/ui-harness.mjs';

fakeWindow({ api: {} });
const { default: HelpView, chipFor, SIGNAL_ROWS } = await import('../app/renderer/app/components/HelpView.tsx');
const { playStartSound } = await import('../app/renderer/app/audio/start-sound.ts');
const { playCompletionSound } = await import('../app/renderer/app/audio/completion-sound.ts');
const { playNothingHeardSound, playRefusedSound } = await import('../app/renderer/app/audio/notice-sounds.ts');
const { playWarningSound } = await import('../app/renderer/app/audio/warning-sound.ts');

const mounted = [];
afterEach(() => { while (mounted.length) mounted.pop().unmount(); });

async function render({ ipc = {}, api = {} } = {}) {
  const page = fakeWindow({ ipc, api });
  const ui = mount(HelpView);
  mounted.push(ui);
  await settle();
  return { ui, page };
}
const line = (ui, name) => ui.text(ui.one((n) => n.props?.['data-shortcut'] === name, name));

const DICTATE = { label: 'Ctrl+Alt+Z', registered: true, reason: null };
const LIVE = { label: 'Ctrl+Alt+X', registered: true, reason: null };

describe('Help: shortcuts', () => {
  test('shows both shortcuts and that each is working', async () => {
    const { ui } = await render({ ipc: { 'hotkey:get-status': () => DICTATE, 'hotkey:get-live-status': () => LIVE } });
    assert.match(line(ui, 'Dictate'), /Ctrl\+Alt\+Z.*Working/);
    assert.match(line(ui, 'Live'), /Ctrl\+Alt\+X.*Working/);
  });

  test('says which key is not working, and keeps the other as it is', async () => {
    const { ui } = await render({ ipc: { 'hotkey:get-status': () => DICTATE, 'hotkey:get-live-status': () => ({ ...LIVE, registered: false }) } });
    assert.match(line(ui, 'Live'), /Not working \(another app may be using it\)/);
    assert.match(line(ui, 'Dictate'), /Working/);
  });

  test('a key that is off on purpose says why, and is not called broken', async () => {
    const { ui } = await render({ ipc: { 'hotkey:get-status': () => DICTATE, 'hotkey:get-live-status': () => ({ ...LIVE, registered: false, reason: 'Off: same as the dictation hotkey' }) } });
    assert.match(line(ui, 'Live'), /Off: same as the dictation hotkey/);
    assert.doesNotMatch(line(ui, 'Live'), /Not working/);
  });

  test('uses the preload call for live status when there is one', async () => {
    const { ui } = await render({ ipc: { 'hotkey:get-status': () => DICTATE }, api: { getLiveHotkeyStatus: async () => LIVE } });
    assert.match(line(ui, 'Live'), /Working/);
  });

  test('an unanswered or failing status shows no chip instead of a wrong one', async () => {
    const { ui } = await render({ ipc: { 'hotkey:get-status': () => { throw new Error('x'); }, 'hotkey:get-live-status': () => undefined } });
    for (const name of ['Dictate', 'Live']) assert.strictEqual(line(ui, name).trim(), `${name} …`);
    assert.strictEqual(chipFor(null), null);
  });
});

describe('Help: tray signals and files', () => {
  test('each sound button plays the app\'s own cue, and the rest say silent', async () => {
    assert.deepStrictEqual(
      SIGNAL_ROWS.map((r) => [r.label, r.sound?.[0] ?? 'silent', r.sound?.[1] ?? null]),
      [
        ['Ready', 'silent', null],
        ['Listening (start talking)', 'Start chirp', playStartSound],
        ['Working', 'silent', null],
        ['Done', 'Ding', playCompletionSound],
        ['No speech heard', 'Two low notes', playNothingHeardSound],
        ['Not ready yet', 'Blip', playRefusedSound],
        ['Time almost up', 'Warble', playWarningSound],
        ['Problem', 'Warble', playWarningSound],
      ],
    );
  });

  test('the icons are the tray\'s own files', async () => {
    const { ui } = await render();
    const icons = ui.all((n) => n.tag === 'img');
    assert.strictEqual(icons.length, 8);
    for (const img of icons) {
      assert.match(img.props.src, /app\/main\/icons\/tray-\w+\.png$/);
      assert.ok(existsSync(fileURLToPath(img.props.src)), img.props.src);
    }
  });

  test('config and log file paths come from main, each with a Copy that copies exactly it', async () => {
    const copied = [];
    const { ui } = await render({
      ipc: { 'app:get-paths': () => ({ config: '%APPDATA%\\a\\app-config.json', log: '%TEMP%\\a.log' }) },
      api: { copyToClipboard: async (v) => { copied.push(v); return { success: true }; } },
    });
    assert.match(ui.text(), /Config file \(restart to apply\)%APPDATA%\\a\\app-config\.json/);
    for (const b of ui.all((n) => n.tag === 'button' && ui.text(n) === 'Copy')) await ui.click(b);
    assert.deepStrictEqual(copied, ['%APPDATA%\\a\\app-config.json', '%TEMP%\\a.log']);
  });
});
