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

async function render(Component, { ipc = {}, api = {}, props = {}, handlers = {} } = {}) {
  const page = fakeWindow({
    ipc: { ...ipc },
    api: {
      getLastTranscription: async () => null,
      onTranscriptionUpdated: () => () => {},
      onCountdownUpdate: () => () => {},
      ...api,
    },
  });
  const bridge = fakeModelBridge(CATALOG, handlers);
  page.window.electron.model = bridge;
  const ui = mount(Component, props);
  mounted.push(ui);
  await settle();
  return { ui, page, bridge };
}

const urlField = (ui) => ui.input((p) => String(p.placeholder).startsWith('192.168'));
const keyField = (ui) => ui.input((p) => p.type === 'password');
/** A model row (one line; the click is the whole interaction). */
const modelRow = (ui, id) => ui.one((n) => n.props?.['data-model-id'] === id, id);
const serverRow = (ui) => modelRow(ui, 'server-url');
const standby = (ui) => ui.one((n) => n.props?.['data-field'] === 'standby', 'standby');
const liveSwitch = (ui) => ui.one((n) => n.props?.role === 'switch', 'live preview switch');
const byClass = (ui, name) => ui.all((n) => String(n.props?.className).split(' ').includes(name));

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

describe('PopupApp — footer', () => {
  const state = { rev: 1, engine: 'local', modelId: 'local-fixture', status: 'ready', reason: null, gpu: 'indeterminate' };
  const footer = (ui) => ui.text(byClass(ui, 'l')[0]);

  test('one line, the one selected model, whatever the Recorded|Live switch shows or the picker is open', async (t) => {
    clock(t);
    const { ui } = await render(PopupApp, { ipc: { 'engine:get-state': () => state } });
    const button = (name) => ui.one((n) => n.tag === 'button' && ui.text(n) === name, name);
    assert.strictEqual(footer(ui), 'Ready · CPU English');
    assert.strictEqual(ui.all((n) => n.tag === 'br').length, 0);
    await ui.click(button('Settings'));
    assert.strictEqual(footer(ui), 'Ready · CPU English');
    await ui.click(ui.one((n) => n.props?.['data-mode'] === 'live', 'live tab'));
    assert.strictEqual(footer(ui), 'Ready · CPU English', 'the Live tab changes the ratings only');
    await ui.click(ui.one((n) => n.props?.['data-mode'] === 'recorded', 'recorded tab'));
    assert.strictEqual(footer(ui), 'Ready · CPU English');
    await ui.click(button('Settings'));
    assert.strictEqual(footer(ui), 'Ready · CPU English');
  });
});

describe('PopupApp — 3.2.9', () => {
  test('a problem main holds is shown with what to do, and goes when main clears it', async (t) => {
    clock(t);
    const { ui, page } = await render(PopupApp, { ipc: { 'notice:get': () => 'No microphone found. Plug one in, then press the hotkey again.' } });
    const alerts = () => ui.all((n) => n.props.role === 'alert').map((n) => ui.text(n));
    assert.deepStrictEqual(alerts(), ['No microphone found. Plug one in, then press the hotkey again.']);
    page.emit('ipc:notice:changed', {}, null);
    await settle();
    assert.deepStrictEqual(alerts(), []);
  });

  test('milliseconds are shown rounded', async (t) => {
    clock(t);
    const { ui } = await render(PopupApp, { api: { getLastTranscription: async () => ({ text: 'x', processingTime: 123.40000000000327 }) } });
    assert.match(ui.text(), /123ms/);
    assert.doesNotMatch(ui.text(), /123\.4/);
  });

  test('Debug: the log file says off unless switched on, and Save log shows where it went', async (t) => {
    clock(t);
    const { ui, page } = await render(PopupApp, {
      ipc: { 'app:get-paths': () => ({ config: 'C', log: 'L', logging: false }), 'debug:save-log': () => ({ success: true, path: 'D\\mvp.txt' }) },
    });
    const button = (name) => ui.one((n) => n.tag === 'button' && ui.text(n) === name, name);
    await ui.click(button('Debug'));
    assert.match(ui.text(), /Log file \(off\)L/);
    await ui.click(button('Save log'));
    assert.strictEqual(page.asked('debug:save-log').length, 1);
    assert.match(ui.text(), /Saved to.*D\\mvp\.txt/);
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
    await ui.click(serverRow(ui));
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
        'cloud:configure': () => ({ success: true }),
      },
    });
    await advance(t, 120_000); // the wait expires; the panel carries on
    await ui.click(serverRow(ui));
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

  test('typing an address is enough: it is saved once, checked, and the server names its model', async (t) => {
    clock(t);
    const { ui, page } = await render(SettingsPanel, {
      ipc: {
        'cloud:get-config': () => ({}),
        'cloud:configure': () => ({ success: true }),
        'cloud:test-connection': () => ({ success: true, status: 200, modelCount: 1, modelNames: ['Parakeet v2'] }),
      },
    });
    await ui.click(serverRow(ui));
    await ui.type(urlField(ui), '192.168.1.169:20300');
    await advance(t, 700);
    await settle();
    assert.strictEqual(page.asked('cloud:configure').length, 1);
    assert.strictEqual(page.asked('cloud:test-connection').length, 1);
    assert.match(ui.text(), /Reachable\s*Parakeet v2/);
  });

  test('an answer about the old address is dropped once the address is edited', async (t) => {
    clock(t);
    const answers = [];
    const { ui } = await render(SettingsPanel, {
      ipc: {
        'cloud:get-config': () => ({}),
        'cloud:configure': () => ({ success: true }),
        'cloud:test-connection': () => new Promise((r) => { answers.push(r); }),
      },
    });
    await ui.click(serverRow(ui));
    await ui.type(urlField(ui), '10.0.0.1:1');
    await advance(t, 700);
    await ui.type(urlField(ui), '10.0.0.2:1');
    answers[0]({ success: true, status: 200, modelNames: ['Old'] });
    await settle();
    assert.doesNotMatch(ui.text(), /Reachable|Old|Testing/);
  });

  test('with a key saved, a half-typed address is not contacted until the field is left', async (t) => {
    clock(t);
    const { ui, page } = await render(SettingsPanel, {
      ipc: {
        'cloud:get-config': () => ({ apiKey: 'k' }),
        'cloud:configure': () => ({ success: true }),
        'cloud:test-connection': () => ({ success: true, status: 200, modelNames: ['Redux'] }),
      },
    });
    await ui.click(serverRow(ui));
    urlField(ui).props.onFocus();
    await ui.type(urlField(ui), '192.168.1.1:20300');
    await advance(t, 700);
    assert.deepStrictEqual(page.asked('cloud:test-connection'), []);
    await ui.type(urlField(ui), '192.168.1.10:20300');
    urlField(ui).props.onBlur();
    await settle();
    assert.strictEqual(page.asked('cloud:test-connection').length, 1);
    assert.match(ui.text(), /Reachable\s*Redux/);
  });

  test('a saved server is checked when its fields open', async (t) => {
    clock(t);
    const { ui, page } = await render(SettingsPanel, {
      ipc: {
        'cloud:get-config': () => ({ endpointUrl: '10.0.0.1:1', apiKey: 'k' }),
        'cloud:test-connection': () => ({ success: false, status: 401 }),
      },
    });
    await ui.click(serverRow(ui));
    await settle();
    assert.deepStrictEqual(page.asked('cloud:configure'), [], 'looking saves nothing');
    assert.match(ui.text(), /Key rejected/);
  });

  test('Test Connection stops at a refused save and shows the reason', async (t) => {
    clock(t);
    const { ui, page } = await render(SettingsPanel, {
      ipc: {
        'cloud:get-config': () => ({ endpointUrl: 'ftp://x', selectedModel: 'parakeet-tdt-0.6b-v2-int8' }),
        'cloud:configure': () => ({ success: false, error: 'Not a web address' }),
      },
    });
    await ui.click(serverRow(ui));
    const before = page.asked('cloud:test-connection').length;
    await ui.click(ui.button('Test Connection'));
    assert.strictEqual(page.asked('cloud:test-connection').length, before);
    assert.match(ui.text(), /Not a web address/);
  });

  test('a model select main never answers says so on the row', async (t) => {
    clock(t);
    const { ui } = await render(SettingsPanel, { handlers: { select: never } });
    const clicked = ui.click(modelRow(ui, 'hosted-fixture'));
    await advance(t, 180_000);
    await clicked;
    // The row shows a short red phrase; the full message is its title.
    const said = ui.all((n) => n.tag === 'span' && n.props.title === NO_REPLY_MESSAGE, modelRow(ui, 'hosted-fixture'));
    assert.strictEqual(said.length, 1, ui.text());
  });
});

describe('SettingsPanel — GPU status and failed loads', () => {
  test('a GPU check with no reply claims nothing; one that fails says not available', async (t) => {
    clock(t);
    const silent = await render(SettingsPanel, { ipc: { 'webgpu:check-availability': never } });
    await advance(t, 60_000);
    assert.doesNotMatch(silent.ui.text(), /not available/i);
    silent.ui.unmount();

    const failed = await render(SettingsPanel, {
      ipc: { 'webgpu:check-availability': () => { throw new Error('boom'); } },
    });
    assert.match(failed.ui.text(), /GPU \(WebGPU\) · not available/);
  });

  test('a failed load says so on the row (main\'s reason), nothing polls, and the row still takes a click', async (t) => {
    clock(t);
    const { ui, bridge } = await render(SettingsPanel);
    await ui.click(modelRow(ui, GPU_ID));
    assert.deepStrictEqual(bridge.asked('select'), [[GPU_ID]]);
    await bridge.push({ active: { modelId: 'local-fixture' }, pending: { modelId: GPU_ID, jobId: 'j1' }, jobs: { [GPU_ID]: { phase: 'loading' } } });
    assert.match(ui.text(), /loading…/);
    await bridge.push({ active: { modelId: 'local-fixture' }, jobs: { [GPU_ID]: { phase: 'failed', reason: 'GPU model did not load' } } });
    await advance(t, 2000);
    assert.match(ui.text(), /GPU model did not load/);
    assert.strictEqual(modelRow(ui, 'local-fixture').props['aria-checked'], true, 'the working model stays active');
    await ui.click(modelRow(ui, GPU_ID));
    assert.strictEqual(bridge.asked('select').length, 2);
    assert.strictEqual(bridge.asked('catalog').length, 2, 'one refetch for the settled job, no polling');
  });
});

describe('SettingsPanel — no volume control', () => {
  const MIC_SAVE = async (ui) => { standby(ui).props.onChange({ target: { value: 'release' } }); await settle(); };

  test('there is no volume or mute control, whatever an old config saved', async (t) => {
    clock(t);
    const { ui, page } = await render(SettingsPanel, {
      ipc: { 'app-config:get': () => ({ soundVolume: 25, soundMuted: true, micIdleReleaseMs: 60000 }) },
    });
    assert.doesNotMatch(ui.text(), /Sound volume|Mute|volume/i);
    assert.strictEqual(ui.all((n) => n.props?.['aria-pressed'] !== undefined && !n.props['data-mode']).length, 0);
    assert.deepStrictEqual(page.asked('app-config:set'), [], 'an old value is never written back');
  });

  test('a refused microphone save is said, and the next good one clears it', async (t) => {
    clock(t);
    let answer = { success: false, error: 'The settings file cannot be read right now; try again' };
    const { ui } = await render(SettingsPanel, {
      ipc: { 'app-config:get': () => ({}), 'app-config:set': () => answer },
    });
    await MIC_SAVE(ui);
    assert.match(ui.text(), /Not saved\. The settings file cannot be read/);
    answer = { success: true };
    await MIC_SAVE(ui);
    await settle();
    assert.doesNotMatch(ui.text(), /Not saved/);
  });

  test('a microphone save that gets no reply is not shown as saved', async (t) => {
    clock(t);
    const { ui } = await render(SettingsPanel, {
      ipc: { 'app-config:get': () => ({}), 'app-config:set': never },
    });
    await MIC_SAVE(ui);
    await advance(t, 30_000);
    assert.match(ui.text(), /Not saved\. No reply from the app/);
  });
});

describe('SettingsPanel — options', () => {
  const CONFIG = (cfg) => ({ 'app-config:get': () => cfg, 'app-config:set': () => ({ success: true }) });

  test('Live preview window is on unless config says otherwise, and saves the flip', async (t) => {
    clock(t);
    const on = await render(SettingsPanel, { ipc: CONFIG({}) });
    assert.strictEqual(liveSwitch(on.ui).props['aria-checked'], true);
    await on.ui.click(liveSwitch(on.ui));
    assert.strictEqual(liveSwitch(on.ui).props['aria-checked'], false);
    assert.deepStrictEqual(on.page.asked('app-config:set'), [[{ livePreviewWindow: false }]]);
    on.ui.unmount();

    const off = await render(SettingsPanel, { ipc: CONFIG({ livePreviewWindow: false }) });
    assert.strictEqual(liveSwitch(off.ui).props['aria-checked'], false);
  });

  test('Microphone standby is one dropdown over the two config keys', async (t) => {
    clock(t);
    const { ui, page } = await render(SettingsPanel, { ipc: CONFIG({ micReadinessMode: 'keep-ready', micIdleReleaseMs: 300000 }) });
    assert.strictEqual(standby(ui).props.value, '300000');
    assert.deepStrictEqual(ui.all((n) => n.tag === 'option', standby(ui)).map((n) => ui.text(n)), [
      ...['30 sec', '1 min', '2 min', '5 min', '10 min', '30 min', '1 hour'].map((v) => `Keep ready · ${v}`), 'Release after each use',
    ]);
    await ui.type(standby(ui), '3600000');
    await ui.type(standby(ui), 'release');
    assert.deepStrictEqual(page.asked('app-config:set'), [
      [{ micReadinessMode: 'keep-ready', micIdleReleaseMs: 3600000 }], [{ micReadinessMode: 'release-each' }],
    ]);
  });

  test('the shortcuts and the live typing controls are not in Settings', async (t) => {
    clock(t);
    const { ui, page } = await render(SettingsPanel, { ipc: CONFIG({}) });
    assert.doesNotMatch(ui.text(), /Shortcuts|Live typing|Live key|Marker|Insert|Type into the focused app/);
    assert.deepStrictEqual(page.asked('live:get-settings'), []);
    assert.deepStrictEqual(ui.all((n) => n.tag === 'input'), []);
  });
});

describe('PopupApp — the card', () => {
  const titleButton = (ui, label) => ui.one((n) => n.tag === 'button' && n.props['aria-label'] === label, label);
  const footButton = (ui, name) => ui.one((n) => n.tag === 'button' && ui.text(n) === name, name);
  const view = (ui, id) => ui.all((n) => n.props?.['data-testid'] === id).length;

  test('the header says the app\'s version, as main reports it', async (t) => {
    clock(t);
    const { ui } = await render(PopupApp, { ipc: { 'app:get-version': () => '9.8.7' } });
    assert.strictEqual(ui.text(byClass(ui, 'ver')[0]), '9.8.7');
  });

  test('footer: Debug then Settings; each toggles its view, the transcript is the view under them', async (t) => {
    clock(t);
    const { ui, page } = await render(PopupApp, { ipc: { 'app:get-paths': () => ({ config: 'C', log: '%TEMP%\\x.log', logging: true }) } });
    assert.match(ui.text(byClass(ui, 'foot')[0]), /DebugSettings$/);
    assert.match(ui.text(), /No transcription yet/);
    await ui.click(footButton(ui, 'Settings'));
    assert.match(ui.text(), /External server/);
    await ui.click(footButton(ui, 'Settings'));
    assert.match(ui.text(), /No transcription yet/);
    await ui.click(footButton(ui, 'Debug'));
    assert.strictEqual(view(ui, 'debug-view'), 1);
    assert.match(ui.text(), /Console output.*Open console.*Save log.*Log file \(on\)%TEMP%\\x\.log/);
    await ui.click(footButton(ui, 'Open console'));
    assert.strictEqual(page.asked('debug:open-devtools').length, 1);
  });

  test('? toggles Help and goes back to where it was', async (t) => {
    clock(t);
    const { ui } = await render(PopupApp);
    await ui.click(footButton(ui, 'Settings'));
    await ui.click(titleButton(ui, 'Help'));
    assert.strictEqual(view(ui, 'help-view'), 1);
    await ui.click(titleButton(ui, 'Help'));
    assert.strictEqual(view(ui, 'help-view'), 0);
    assert.match(ui.text(), /External server/);
  });

  test('a view that is not a card asks for the minimum height', async (t) => {
    clock(t);
    const { page } = await render(PopupApp);
    assert.deepStrictEqual(page.asked('popup:set-height'), [[300]]);
  });
});

describe('PopupApp — live transcribe', () => {
  const alerts = (ui) => ui.all((n) => n.props.role === 'alert').map((n) => ui.text(n));
  const live = (status) => ({ ipc: { 'hotkey:get-status': () => ({ label: 'Ctrl+Alt+Z', registered: true }), 'hotkey:get-live-status': () => status } });

  test('a live hotkey that did not register is said, and dictation is not blamed', async () => {
    const { ui } = await render(PopupApp, live({ label: 'Ctrl+Alt+X', registered: false, reason: null }));
    assert.strictEqual(alerts(ui).length, 1);
    assert.match(alerts(ui)[0], /Live hotkey Ctrl\+Alt\+X is not working/);
    assert.match(alerts(ui)[0], /Dictation is not affected/);
  });

  test('a live hotkey that is off on purpose, or working, shows no banner', async () => {
    for (const status of [
      { label: 'Ctrl+Alt+X', registered: false, reason: 'Off: same as the dictation hotkey' },
      { label: 'Ctrl+Alt+X', registered: true, reason: null },
    ]) {
      const { ui } = await render(PopupApp, live(status));
      assert.deepStrictEqual(alerts(ui), []);
      ui.unmount();
    }
  });

  test('partial text replaces the transcript while live runs, settled and tentative apart, and goes away when it ends', async () => {
    let push;
    const { ui } = await render(PopupApp, {
      ipc: live({ label: 'Ctrl+Alt+X', registered: true, reason: null }).ipc,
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
