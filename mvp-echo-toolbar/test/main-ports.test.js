/** The small main-process ports the new toolbar needs: popup size, paths, terminals, config keys, live:support. */
const { test, describe } = require('node:test');
const assert = require('node:assert');

require('../testkit/electron-stub').installElectronStub();
require('../testkit/electron-stub').silenceLogger();

const { fitPopup, popupWorkAreaHeight, POPUP_WIDTH, POPUP_MIN_HEIGHT } = require('../app/main/popup-size');
const { displayPaths } = require('../app/main/app-paths');
const { isTerminal, emitFor } = require('../app/main/live-type/terminals');
const { invalidConfigKeys, sanitizeAppConfig } = require('../app/main/lifecycle');
const { createLiveIpc } = require('../app/main/live-ipc');

describe('popup height', () => {
  test('clamped to [300, work area], width fixed', () => {
    assert.strictEqual(POPUP_WIDTH, 380);
    assert.deepStrictEqual(fitPopup(520.4, 1040), { width: 380, height: 521 });
    assert.deepStrictEqual(fitPopup(10, 1040), { width: 380, height: POPUP_MIN_HEIGHT });
    assert.deepStrictEqual(fitPopup(5000, 1040), { width: 380, height: 1040 });
  });

  test('a work area shorter than the minimum wins', () => {
    assert.deepStrictEqual(fitPopup(500, 280), { width: 380, height: 280 });
  });

  test('a bad height or work area is refused', () => {
    for (const h of [NaN, Infinity, '500', -1, undefined]) assert.strictEqual(fitPopup(h, 1000), null);
    assert.strictEqual(popupWorkAreaHeight(null), null);
    assert.strictEqual(popupWorkAreaHeight({ workArea: { height: 900 } }), 900);
  });
});

describe('paths shown in Help and Debug', () => {
  const dirs = { appData: 'C:\\Users\\u\\AppData\\Roaming', tmp: 'C:\\Users\\u\\AppData\\Local\\Temp' };
  test('on Windows the folder prefixes are the environment names', () => {
    assert.deepStrictEqual(displayPaths({
      platform: 'win32', ...dirs,
      config: `${dirs.appData}\\mvp-echo-toolbar\\app-config.json`,
      log: `${dirs.tmp}\\mvp-echo-toolbar-debug.log`,
    }), { config: '%APPDATA%\\mvp-echo-toolbar\\app-config.json', log: '%TEMP%\\mvp-echo-toolbar-debug.log' });
  });
  test('elsewhere the real path', () => {
    assert.deepStrictEqual(displayPaths({ platform: 'linux', appData: '/h', tmp: '/tmp', config: '/h/a.json', log: '/tmp/x.log' }),
      { config: '/h/a.json', log: '/tmp/x.log' });
  });
});

describe('terminals release whole sentences', () => {
  test('by window class or process', () => {
    assert.ok(isTerminal({ className: 'CASCADIA_HOSTING_WINDOW_CLASS' }));
    assert.ok(isTerminal({ className: 'ConsoleWindowClass' }));
    assert.ok(isTerminal({ className: 'Window Class', processName: 'PuTTY.exe' }));
    assert.strictEqual(isTerminal({ className: 'Chrome_WidgetWin_1', processName: 'chrome.exe' }), false);
    assert.strictEqual(isTerminal(null), false);
  });
  test('emitFor', () => {
    assert.strictEqual(emitFor({ processName: 'pwsh.exe' }), 'sentence');
    assert.strictEqual(emitFor(undefined), 'balanced');
  });
});

describe('new app-config keys', () => {
  test('livePreviewWindow is a boolean, default on', () => {
    assert.deepStrictEqual(invalidConfigKeys({ livePreviewWindow: 'no' }), ['livePreviewWindow']);
    assert.strictEqual(sanitizeAppConfig({}, {}).config.livePreviewWindow, true);
    assert.strictEqual(sanitizeAppConfig({ livePreviewWindow: false }, {}).config.livePreviewWindow, false);
  });
  test('hiddenModels is a list of ids, or null for the registry default', () => {
    assert.deepStrictEqual(invalidConfigKeys({ hiddenModels: null }), []);
    assert.deepStrictEqual(invalidConfigKeys({ hiddenModels: ['local-whistle'] }), []);
    assert.deepStrictEqual(invalidConfigKeys({ hiddenModels: [1] }), ['hiddenModels']);
    assert.strictEqual(sanitizeAppConfig({}, {}).config.hiddenModels, undefined);
  });
});

function live({ state, foreground, preview } = {}) {
  const calls = [];
  const ipc = createLiveIpc({
    engine: { state: state || { modelId: 'local-fast', engine: 'local' } },
    ensurePopup: async () => { calls.push('ensure'); return { ok: true }; },
    showPopupInactive: () => calls.push('show'),
    sendToPopup: () => calls.push('send'),
    setLiveActive: (v) => calls.push(`active:${v}`),
    ...(foreground ? { foreground } : {}),
    ...(preview ? { previewEnabled: preview } : {}),
  });
  const handlers = new Map();
  ipc.register({ handle: (c, fn) => handlers.set(c, fn) });
  return { calls, ask: (id) => handlers.get('live:support')({}, id), update: (v) => handlers.get('live:update')({}, v) };
}

describe('live:support', () => {
  test('carries recorded limits, the emit preset and whether the loader streams', async () => {
    const h = live({ foreground: async () => ({ className: 'ConsoleWindowClass' }) });
    const r = await h.ask('webgpu-fluid-speech-mini');
    assert.deepStrictEqual(r.recorded, { singlePassMaxS: 30, chunkS: 26, contextS: 2 });
    assert.strictEqual(r.emit, 'sentence');
    assert.strictEqual(r.streaming, false);
    assert.strictEqual((await h.ask('webgpu-nemotron-streaming')).streaming, true);
  });

  test('an unreadable foreground is not a terminal; a server model has no limits', async () => {
    const h = live({ foreground: async () => { throw new Error('nope'); } });
    const r = await h.ask('some-server-model');
    assert.strictEqual(r.emit, 'balanced');
    assert.strictEqual(r.recorded, null);
    assert.strictEqual(r.success, true);
  });
});

describe('the live preview window switch', () => {
  const on = { active: true, committed: 'a', tentative: '', seq: 1 };
  test('off: the popup is not created or shown, partials still go to an open one', async () => {
    const h = live({ preview: () => false });
    assert.deepStrictEqual(await h.update(on), { success: true });
    await h.update({ ...on, active: false });
    assert.deepStrictEqual(h.calls, ['send', 'send']);
  });
  test('on: shown once, as before', async () => {
    const h = live({ preview: () => true });
    await h.update(on);
    await h.update(on);
    await h.update({ ...on, active: false });
    assert.deepStrictEqual(h.calls, ['active:true', 'ensure', 'show', 'send', 'ensure', 'send', 'active:false', 'send']);
  });
});
