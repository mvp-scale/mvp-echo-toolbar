/**
 * The REAL PopupApp and SettingsPanel: the wiring between what main says and
 * what the user sees.
 */
import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert';
import { fakeWindow, mount, settle } from '../testkit/ui-harness.mjs';
import { row, fakeModelBridge } from './model-picker-fixtures.mjs';

// PopupApp decides "am I in Electron" as it loads.
fakeWindow({ api: {} });
const { default: PopupApp } = await import('../app/renderer/app/PopupApp.tsx');
const { default: SettingsPanel } = await import('../app/renderer/app/components/SettingsPanel.tsx');
const { CLIPBOARD_DEADLINE_MS, NO_REPLY_MESSAGE } = await import('../app/renderer/app/ipc-deadlines.ts');

const never = () => new Promise(() => {});
// Fixture ids: the picker is built from the catalog, so what they are called is irrelevant.
const GPU_ID = 'webgpu-fixture';
const CATALOG = [
  row('hosted-fixture', { label: 'Hosted English', group: 'server', state: 'installed' }),
  row(GPU_ID, { label: 'GPU English', group: 'webgpu', state: 'installed' }),
  row('local-fixture', { label: 'CPU English', state: 'installed', selected: true }),
];

const mounted = [];
const quiet = { log: console.log, warn: console.warn, error: console.error };
afterEach(() => {
  while (mounted.length) mounted.pop().unmount();
  Object.assign(console, quiet);
});

function clock(t) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  console.log = console.warn = console.error = () => {};
}
const advance = async (t, ms) => { await settle(); t.mock.timers.tick(ms); await settle(); };

async function render(Component, { ipc = {}, api = {}, props = {} } = {}) {
  const page = fakeWindow({
    ipc: { ...ipc },
    api: {
      getLastTranscription: async () => null,
      onTranscriptionUpdated: () => () => {},
      onCountdownUpdate: () => () => {},
      ...api,
    },
  });
  page.window.electron.model = fakeModelBridge(CATALOG);
  const ui = mount(Component, props);
  mounted.push(ui);
  await settle();
  return { ui, page };
}

const urlField = (ui) => ui.input((p) => String(p.placeholder).startsWith('http'));
const keyField = (ui) => ui.input((p) => p.type === 'password');
/** A card's button by its label. */
const cardButton = (ui, id, label) =>
  ui.all((n) => n.tag === 'button' && ui.text(n) === label, ui.one((n) => n.props?.['data-model-id'] === id, id))[0];

describe('PopupApp — hotkey banner', () => {
  test('an unregistered hotkey is said, asked again on focus, and the listener is removed', async (t) => {
    clock(t);
    let registered = false;
    const { ui, page } = await render(PopupApp, {
      ipc: { 'hotkey:get-status': () => ({ label: 'Ctrl+Alt+Q', registered }) },
    });
    const alerts = () => ui.all((n) => n.props.role === 'alert').map((n) => ui.text(n));
    assert.strictEqual(alerts().length, 1);
    assert.match(alerts()[0], /Hotkey Ctrl\+Alt\+Q is not working/);

    registered = true;
    page.emit('focus');
    await settle();
    assert.deepStrictEqual(alerts(), []);
    assert.strictEqual(page.asked('hotkey:get-status').length, 2);

    ui.unmount();
    assert.deepStrictEqual(page.listeners('focus'), []);
  });
});

describe('PopupApp — countdown and copy', () => {
  test('a countdown over a minute shows minutes', async (t) => {
    clock(t);
    let push;
    const { ui } = await render(PopupApp, { api: { onCountdownUpdate: (fn) => { push = fn; return () => {}; } } });
    push({ active: true, remaining: 90, total: 600 });
    await settle();
    assert.match(ui.text(), /1:30/);
  });

  for (const [name, copy, badge] of [
    ['an answered copy', async () => ({ success: true }), 'Copied!'],
    ['a copy main never answers', never, 'Copy failed'],
    ['a copy that rejects', async () => { throw new Error('busy'); }, 'Copy failed'],
  ]) {
    test(`${name} shows "${badge}"`, async (t) => {
      clock(t);
      const { ui } = await render(PopupApp, {
        api: { getLastTranscription: async () => ({ text: 'some words' }), copyToClipboard: copy },
      });
      const box = ui.one((n) => n.tag === 'div' && String(n.props.className).startsWith('px-3 py-2 cursor-pointer'), 'transcript');
      const clicked = box.props.onClick();
      // Only the unanswered one needs the clock; the badge clears itself 1.5s on.
      if (copy === never) await advance(t, CLIPBOARD_DEADLINE_MS);
      await clicked;
      await settle();
      assert.ok(ui.text().includes(badge), ui.text());
    });
  }
});

describe('SettingsPanel — endpoint', () => {
  test('a refused autosave says why under the address, until it is edited', async (t) => {
    clock(t);
    const { ui, page } = await render(SettingsPanel, {
      ipc: {
        'cloud:get-config': () => ({ selectedModel: 'parakeet-tdt-0.6b-v2-int8' }),
        'cloud:configure': () => ({ success: false, error: 'Not a web address' }),
      },
    });
    await ui.click(ui.button('Set server address'));
    await ui.type(urlField(ui), 'ftp://x');
    await advance(t, 700);
    assert.deepStrictEqual(page.asked('cloud:configure'), [[{ endpointUrl: 'ftp://x', apiKey: '' }]]);
    assert.match(ui.text(), /Not saved\. Not a web address/);
    await ui.type(urlField(ui), 'ftp://xy');
    assert.doesNotMatch(ui.text(), /Not saved/);
  });

  test('a late config keeps what was typed, fills what was not, and nothing is saved before it', async (t) => {
    clock(t);
    let answer;
    const { ui, page } = await render(SettingsPanel, {
      ipc: {
        'cloud:get-config': () => new Promise((r) => { answer = r; }),
        'engine:switch-model': () => ({ success: false, error: 'Remote endpoint not configured' }),
        'cloud:configure': () => ({ success: true }),
      },
    });
    await advance(t, 120_000); // the wait expires; the panel carries on
    await ui.click(ui.button('Set server address'));
    await ui.type(urlField(ui), 'http://typed');
    await advance(t, 700);
    assert.deepStrictEqual(page.asked('cloud:configure'), [], 'an unloaded key must not be saved as blank');

    answer({ endpointUrl: 'http://stored', apiKey: 'stored-key' });
    await settle();
    assert.strictEqual(urlField(ui).props.value, 'http://typed');
    assert.strictEqual(keyField(ui).props.value, 'stored-key');
    await advance(t, 700);
    assert.deepStrictEqual(page.asked('cloud:configure'), [[{ endpointUrl: 'http://typed', apiKey: 'stored-key' }]]);
  });

  test('Test Connection stops at a refused save and shows the reason', async (t) => {
    clock(t);
    const { ui, page } = await render(SettingsPanel, {
      ipc: {
        'cloud:get-config': () => ({ endpointUrl: 'ftp://x', selectedModel: 'parakeet-tdt-0.6b-v2-int8' }),
        'cloud:configure': () => ({ success: false, error: 'Not a web address' }),
      },
    });
    await ui.click(ui.button('Set server address'));
    await ui.click(ui.button('Test Connection'));
    assert.deepStrictEqual(page.asked('cloud:test-connection'), []);
    assert.match(ui.text(), /Not a web address/);
  });

  test('a model switch main never answers says so on the card', async (t) => {
    clock(t);
    const { ui } = await render(SettingsPanel, { ipc: { 'engine:switch-model': never } });
    const clicked = ui.click(cardButton(ui, 'hosted-fixture', 'Use'));
    await advance(t, 180_000);
    await clicked;
    assert.ok(ui.text().includes(NO_REPLY_MESSAGE), ui.text());
  });
});

describe('SettingsPanel — GPU status and failed loads', () => {
  test('a GPU check with no reply claims nothing; one that fails says not available', async (t) => {
    clock(t);
    const silent = await render(SettingsPanel, { ipc: { 'webgpu:check-availability': never } });
    await advance(t, 60_000);
    assert.doesNotMatch(silent.ui.text(), /WebGPU:/);
    silent.ui.unmount();

    const failed = await render(SettingsPanel, {
      ipc: { 'webgpu:check-availability': () => { throw new Error('boom'); } },
    });
    assert.match(failed.ui.text(), /WebGPU: Not available/);
  });

  test('a failed load says so on the card, nothing polls, and the card still takes a click', async (t) => {
    clock(t);
    const { ui, page } = await render(SettingsPanel, {
      ipc: { 'engine:switch-model': () => ({ success: true }), 'webgpu:model-status': () => ({ downloaded: false }) },
    });
    await ui.click(cardButton(ui, GPU_ID, 'Use'));
    await advance(t, 2000);
    assert.deepStrictEqual(page.asked('webgpu:model-status'), [], 'no 2 s poll waits on the download any more');

    await ui.update({ engineState: { engine: 'webgpu', modelId: GPU_ID, status: 'failed' } });
    await advance(t, 2000);
    assert.match(ui.text(), /Failed to load/);
    await ui.click(cardButton(ui, GPU_ID, 'Retry'));
    assert.strictEqual(page.asked('engine:switch-model').length, 2);
    assert.deepStrictEqual(page.asked('webgpu:model-status'), []);
  });
});

describe('SettingsPanel — sounds (UX-12)', () => {
  const MUTE = 'Mute done & countdown';
  const pressed = (ui) => ui.all((n) => n.tag === 'button' && n.props['aria-pressed'] === true).map((n) => ui.text(n));

  test('full volume is shown by default', async (t) => {
    clock(t);
    const { ui } = await render(SettingsPanel, { ipc: { 'app-config:get': () => ({}) } });
    assert.deepStrictEqual(pressed(ui), ['100%']);
  });

  for (const [saved, shown] of [
    [{ soundVolume: 50, soundMuted: false }, ['50%']],
    [{ soundVolume: 50, soundMuted: true }, [MUTE]],
  ]) {
    test(`the saved setting ${JSON.stringify(saved)} is shown`, async (t) => {
      clock(t);
      const { ui } = await render(SettingsPanel, { ipc: { 'app-config:get': () => saved } });
      assert.deepStrictEqual(pressed(ui), shown);
    });
  }

  test('mute and volume are each saved with one write', async (t) => {
    clock(t);
    const { ui, page } = await render(SettingsPanel, {
      ipc: { 'app-config:get': () => ({}), 'app-config:set': () => ({ success: true }) },
    });
    await ui.click(ui.button(MUTE));
    assert.deepStrictEqual(pressed(ui), [MUTE]);
    await ui.click(ui.button('25%'));
    assert.deepStrictEqual(pressed(ui), ['25%']);
    assert.deepStrictEqual(page.asked('app-config:set'), [
      [{ soundMuted: true }],
      [{ soundVolume: 25, soundMuted: false }],
    ]);
  });

  test('the control says what Mute and volume each affect', async (t) => {
    clock(t);
    const { ui } = await render(SettingsPanel, { ipc: { 'app-config:get': () => ({}) } });
    assert.ok(ui.button(MUTE));
    assert.ok(ui.text().includes(
      'Volume applies to every sound. Mute silences only the done sound and the countdown warning '
      + '(the popup still counts down). The start chirp and problem sounds still play at your last volume.'), ui.text());
  });

  const SOUND_SAVE = (ui) => ui.button(MUTE);
  const MIC_SAVE = (ui) => ui.all((n) => n.tag === 'button' && /^Release after each/.test(ui.text(n)))[0];
  for (const [what, pick] of [['sound', SOUND_SAVE], ['microphone', MIC_SAVE]]) {
    test(`a refused ${what} save is said, and the next good one clears it`, async (t) => {
      clock(t);
      let answer = { success: false, error: 'The settings file cannot be read right now; try again' };
      const { ui } = await render(SettingsPanel, {
        ipc: { 'app-config:get': () => ({}), 'app-config:set': () => answer },
      });
      await ui.click(pick(ui));
      await settle();
      assert.match(ui.text(), /Not saved\. The settings file cannot be read/);
      answer = { success: true };
      await ui.click(pick(ui));
      await settle();
      assert.doesNotMatch(ui.text(), /Not saved/);
    });
  }

  test('a save that gets no reply is not shown as saved', async (t) => {
    clock(t);
    const { ui } = await render(SettingsPanel, {
      ipc: { 'app-config:get': () => ({}), 'app-config:set': never },
    });
    await ui.click(ui.button(MUTE));
    await advance(t, 30_000);
    assert.match(ui.text(), /Not saved\. No reply from the app/);
  });
});

describe('PopupApp — live transcribe', () => {
  const alerts = (ui) => ui.all((n) => n.props.role === 'alert').map((n) => ui.text(n));
  const live = (status) => ({ ipc: { 'hotkey:get-status': () => ({ label: 'Ctrl+Alt+Z', registered: true }), 'hotkey:get-live-status': () => status } });

  test('a live hotkey that did not register is said, and dictation is not blamed', async () => {
    const { ui } = await render(PopupApp, live({ label: 'Ctrl+Alt+Shift+Z', registered: false, reason: null }));
    assert.strictEqual(alerts(ui).length, 1);
    assert.match(alerts(ui)[0], /Live hotkey Ctrl\+Alt\+Shift\+Z is not working/);
    assert.match(alerts(ui)[0], /Dictation is not affected/);
  });

  test('a live hotkey that is off on purpose, or working, shows no banner', async () => {
    for (const status of [
      { label: 'Ctrl+Alt+Shift+Z', registered: false, reason: 'Off: same as the dictation hotkey' },
      { label: 'Ctrl+Alt+Shift+Z', registered: true, reason: null },
    ]) {
      const { ui } = await render(PopupApp, live(status));
      assert.deepStrictEqual(alerts(ui), []);
      ui.unmount();
    }
  });

  test('partial text replaces the transcript while live runs, settled and tentative apart, and goes away when it ends', async () => {
    let push;
    const { ui } = await render(PopupApp, {
      ipc: live({ label: 'Ctrl+Alt+Shift+Z', registered: true, reason: null }).ipc,
      api: { onLivePartial: (cb) => { push = cb; return () => {}; } },
    });
    assert.strictEqual(ui.all((n) => n.props['data-testid'] === 'live-transcript').length, 0);
    push({ active: true, committed: 'hello there', tentative: 'my fri', seq: 2 });
    await settle();
    const view = ui.one((n) => n.props['data-testid'] === 'live-transcript', 'live view');
    assert.match(ui.text(view), /hello there my fri/);
    const grey = ui.all((n) => n.tag === 'span' && ui.text(n) === 'my fri', view);
    assert.strictEqual(grey.length, 1, 'the tentative words are their own element');
    push({ active: false, committed: 'hello there my friend', tentative: '', seq: 3 });
    await settle();
    assert.strictEqual(ui.all((n) => n.props['data-testid'] === 'live-transcript').length, 0);
  });

  test('before any word, the live view says it is listening', async () => {
    let push;
    const { ui } = await render(PopupApp, { api: { onLivePartial: (cb) => { push = cb; return () => {}; } } });
    push({ active: true, committed: '', tentative: '', seq: 0 });
    await settle();
    assert.match(ui.text(), /Listening/);
  });
});
