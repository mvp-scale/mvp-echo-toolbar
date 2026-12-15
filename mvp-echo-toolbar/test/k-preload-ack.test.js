/** MP-05 — the preload confirms a hotkey press on receipt, before anything handles it. */
const { test } = require('node:test');
const assert = require('node:assert');
const Module = require('module');

test('the receipt goes out first, even when the handler then fails, and carries the press id', () => {
  const events = [];
  const listeners = {};
  const exposed = {};
  const electron = {
    contextBridge: { exposeInMainWorld: (name, api) => { exposed[name] = api; } },
    ipcRenderer: {
      invoke: (channel, ...args) => { events.push([channel, ...args]); return Promise.resolve(); },
      on: (channel, fn) => { listeners[channel] = fn; },
      removeAllListeners: (channel) => { delete listeners[channel]; },
      removeListener() {},
    },
  };
  const load = Module._load;
  Module._load = function (request, ...rest) { return request === 'electron' ? electron : load.call(this, request, ...rest); };
  const log = console.log;
  console.log = () => {};
  try {
    const preload = require.resolve('../app/preload/preload.js');
    delete require.cache[preload];
    require(preload);
  } finally {
    Module._load = load;
    console.log = log;
  }

  assert.strictEqual(listeners['global-shortcut-toggle'], undefined, 'no listener, so nothing to confirm');
  exposed.electronAPI.onGlobalShortcutToggle(() => { events.push(['handled']); throw new Error('handler failed'); });
  assert.throws(() => listeners['global-shortcut-toggle']({}, 7), /handler failed/);
  assert.deepStrictEqual(events, [['capture:toggle-received', 7], ['handled']]);
});
