/**
 * Opening Settings asks `webgpu:check-availability` every time. It used to clear
 * the cache and re-probe the GPU on each ask (logged "GPU probe result" per open).
 * Now the cached answer is served; only an explicit refresh, the first ask, or an
 * indeterminate earlier answer probes.
 */
const { test, describe } = require('node:test');
const assert = require('node:assert');

const { installElectronStub, silenceLogger } = require('../testkit/electron-stub');
const { stub } = installElectronStub();
silenceLogger();
const handlers = new Map();
stub.ipcMain.handle = (ch, fn) => handlers.set(ch, fn);

const { EngineManager } = require('../app/stt/engine-manager');

function manager(answers) {
  const mgr = new EngineManager();
  let probes = 0;
  mgr.setupIPC({});
  mgr.webgpuAdapter.setHiddenWindowGetter(() => ({
    isDestroyed: () => false,
    webContents: { send() {}, executeJavaScript: async () => answers[Math.min(probes++, answers.length - 1)] },
  }));
  return { mgr, probes: () => probes, ask: (opts) => handlers.get('webgpu:check-availability')({}, opts) };
}

describe('webgpu:check-availability', () => {
  test('opening the panel twice probes the GPU once', async () => {
    const m = manager([{ available: true, adapterName: 'A' }]);
    assert.strictEqual((await m.ask()).available, true);
    assert.strictEqual((await m.ask()).adapterName, 'A');
    assert.strictEqual(m.probes(), 1);
  });

  test('an explicit refresh re-probes', async () => {
    const m = manager([{ available: true, adapterName: 'A' }, { available: false, error: 'lost' }]);
    await m.ask();
    assert.strictEqual((await m.ask({ refresh: true })).available, false);
    assert.strictEqual(m.probes(), 2);
    assert.strictEqual((await m.ask()).available, false, 'and the new answer is the cached one');
    assert.strictEqual(m.probes(), 2);
  });

  test('an indeterminate answer is not cached, so the next ask probes again', async () => {
    const m = manager([{ available: false, indeterminate: true }, { available: true }]);
    assert.strictEqual((await m.ask()).indeterminate, true);
    assert.strictEqual((await m.ask()).available, true);
    assert.strictEqual(m.probes(), 2);
  });
});
