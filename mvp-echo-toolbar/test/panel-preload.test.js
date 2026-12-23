/** The live panel's preload: exactly four calls, on exactly its own channels. */
const { test } = require('node:test');
const assert = require('node:assert');
const Module = require('module');

function load() {
  const sent = [];
  const listeners = {};
  const exposed = {};
  const required = [];
  const electron = {
    contextBridge: { exposeInMainWorld: (name, api) => { exposed[name] = api; } },
    ipcRenderer: {
      invoke: (...a) => { sent.push(a); return Promise.resolve('answer'); },
      on: (c, fn) => { (listeners[c] ??= []).push(fn); },
      removeListener: (c, fn) => { listeners[c] = (listeners[c] ?? []).filter((f) => f !== fn); },
    },
  };
  const real = Module._load;
  const file = require.resolve('../app/preload/panel-preload.js');
  Module._load = function (request, parent, ...rest) {
    if (parent?.filename === file) required.push(request);
    return request === 'electron' ? electron : real.call(this, request, parent, ...rest);
  };
  try {
    delete require.cache[file];
    require(file);
  } finally {
    Module._load = real;
  }
  const push = (c, v) => { for (const fn of listeners[c] ?? []) fn({ sender: 'x' }, v); };
  return { sent, listeners, exposed, required, push };
}

test('only electron is required, and window.livePanel has exactly four calls', () => {
  const { exposed, required } = load();
  assert.deepStrictEqual(required, ['electron']);
  assert.deepStrictEqual(Object.keys(exposed), ['livePanel']);
  assert.deepStrictEqual(Object.keys(exposed.livePanel).sort(), ['action', 'getState', 'onLevel', 'onState']);
});

test('getState and action invoke their channels; action sends only the type', async () => {
  const { exposed, sent } = load();
  assert.strictEqual(await exposed.livePanel.getState(), 'answer');
  await exposed.livePanel.action('stop', 'extra');
  assert.deepStrictEqual(sent, [['live-panel:get-state'], ['live-panel:action', { type: 'stop' }]]);
});

for (const [method, channel] of [['onState', 'live-panel:state'], ['onLevel', 'live-panel:level']]) {
  test(`${method} passes the value without the event, and unsubscribes only itself`, () => {
    const { exposed, push, listeners } = load();
    const a = [];
    const b = [];
    const offA = exposed.livePanel[method]((...v) => a.push(v));
    exposed.livePanel[method]((...v) => b.push(v));
    push(channel, 1);
    offA();
    push(channel, 2);
    assert.deepStrictEqual(a, [[1]]);
    assert.deepStrictEqual(b, [[1], [2]]);
    assert.strictEqual(listeners[channel].length, 1);
  });
}
