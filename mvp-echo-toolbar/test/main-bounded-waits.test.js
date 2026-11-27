/**
 * Area B, main process: no wait on the GPU, a window, or a failed model load can
 * pend forever or re-trigger itself. Fake clock + never-resolving stubs.
 */
const { test, describe } = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('node:events');

const { installElectronStub, silenceLogger } = require('../testkit/electron-stub');
const { stub } = installElectronStub();
silenceLogger();
const handlers = new Map();
stub.ipcMain.handle = (ch, fn) => handlers.set(ch, fn);

// Capture the always-on log so the [timing] marks can be asserted.
const logged = [];
require.cache[require.resolve('../app/main/logger.js')].exports.log = (...a) => logged.push(a.join(' '));
const timing = (name) => logged.filter((l) => l.startsWith(`[timing] ${name} `));

const { DEADLINES, DeadlineError, withDeadline } = require('../app/stt/deadlines');
const WebGpuBridgeAdapter = require('../app/stt/adapters/webgpu-bridge-adapter');
const { EngineManager } = require('../app/stt/engine-manager');
const { waitForWindowReady } = require('../app/main/window-ready');

const GPU_MODEL = 'webgpu-parakeet-0.6b';
const never = () => new Promise(() => {});
const flush = () => new Promise((r) => setImmediate(r));
async function settled(promise) {
  let out = { done: false };
  promise.then((value) => { out = { done: true, value }; }, (error) => { out = { done: true, error }; });
  await flush();
  return () => out;
}
const hungWindow = () => ({
  isDestroyed: () => false,
  webContents: { executeJavaScript: never, send: () => {} },
});

describe('withDeadline', () => {
  test('rejects with DeadlineError ("timed out") only once the deadline passes', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const peek = await settled(withDeadline(never(), 1000, 'thing'));
    t.mock.timers.tick(999); await flush();
    assert.strictEqual(peek().done, false);
    t.mock.timers.tick(1); await flush();
    assert.ok(peek().error instanceof DeadlineError);
    assert.match(peek().error.message, /thing timed out after 1000ms/);
  });

  test('passes through a value that arrives in time', async () => {
    assert.strictEqual(await withDeadline(Promise.resolve(7), 1000, 'x'), 7);
  });
});

describe('MP-02 / EN-02 — GPU probe', () => {
  test('a hung probe settles as indeterminate and is not cached', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const adapter = new WebGpuBridgeAdapter();
    adapter.setHiddenWindowGetter(hungWindow);
    const peek = await settled(adapter._probeGpu());
    t.mock.timers.tick(DEADLINES.GPU_PROBE_MS - 1); await flush();
    assert.strictEqual(peek().done, false);
    t.mock.timers.tick(1); await flush();
    assert.strictEqual(peek().value.available, false);
    assert.strictEqual(peek().value.indeterminate, true);
    assert.strictEqual(adapter.getGpuCapability(), null);
  });

  test('webgpu:check-availability path (refreshGpuCapability) has the same bound', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const adapter = new WebGpuBridgeAdapter();
    adapter.setHiddenWindowGetter(hungWindow);
    const peek = await settled(adapter.refreshGpuCapability());
    t.mock.timers.tick(DEADLINES.GPU_PROBE_MS); await flush();
    assert.strictEqual(peek().value?.indeterminate, true);
  });

  test('the ready gate opens with a hung GPU, keeping the saved GPU choice', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const mgr = new EngineManager();
    mgr.webgpuAdapter.setHiddenWindowGetter(hungWindow);
    mgr._cleanupOrphanedTempFiles = () => {};
    mgr._loadEngineState = () => ({ engine: 'webgpu', modelId: GPU_MODEL });
    const saved = [];
    mgr._saveEngineState = (s) => saved.push(s);
    const peek = await settled(mgr.initializeAndSignalReady());
    t.mock.timers.tick(DEADLINES.GPU_PROBE_MS); await flush();
    assert.strictEqual(peek().done, true);
    assert.strictEqual(mgr.state.modelId, GPU_MODEL);
    assert.strictEqual(mgr.state.gpu, 'indeterminate');
    assert.notStrictEqual(mgr.state.status, 'unusable');
  });

  test('initialize() asks neither the GPU nor the remote for a CPU user', async () => {
    const mgr = new EngineManager();
    const calls = [];
    mgr.localSidecarAdapter.isAvailable = async () => ({ available: true });
    mgr.webgpuAdapter.probeGpuCapability = async () => { calls.push('probe'); return never(); };
    for (const name of ['webgpuAdapter', 'remoteAdapter']) {
      mgr[name].isAvailable = async () => { calls.push(name); return never(); };
    }
    mgr._cleanupOrphanedTempFiles = () => {};
    mgr._loadEngineState = () => ({ engine: 'local', modelId: 'local-fast' });
    mgr._saveEngineState = () => {};
    const result = await mgr.initialize();
    assert.deepStrictEqual(calls, []);
    assert.strictEqual(result.adapter, 'local-sidecar');
  });

  test('if restore itself throws, the CPU floor is selected and nothing is persisted', async () => {
    const mgr = new EngineManager();
    mgr._cleanupOrphanedTempFiles = () => {};
    mgr._loadEngineState = () => { throw new Error('boom'); };
    let saves = 0;
    mgr._saveEngineState = () => { saves += 1; };
    const result = await mgr.initialize();
    assert.strictEqual(result.adapter, 'local-sidecar');
    assert.strictEqual(saves, 0);
  });
});

function managerOn(modelId) {
  const mgr = new EngineManager();
  mgr._cleanupOrphanedTempFiles = () => {};
  mgr._loadEngineState = () => ({ modelId });
  mgr._saveEngineState = () => {};
  mgr.webgpuAdapter.probeGpuCapability = async () => 'available';
  mgr.webgpuAdapter.switchModel = async () => {};
  mgr.localSidecarAdapter.switchModel = async () => {};
  const broadcasts = [];
  mgr.setStateBroadcaster((s) => broadcasts.push(s));
  handlers.clear();
  mgr.setupIPC({ getHiddenWindow: () => null });
  const report = (ready) => handlers.get('webgpu:model-ready')({}, ready);
  return { mgr, broadcasts, report };
}

describe('CW-01 — main half: an unchanged readiness report is not rebroadcast', () => {
  test('repeated failed-init reports broadcast once, and the loop terminates', async () => {
    const { mgr, broadcasts, report } = managerOn(GPU_MODEL);
    await mgr.initialize();
    // A renderer that (like the old one) re-inits on every broadcast and fails.
    let attempts = 0;
    let pending = 0;
    mgr.setStateBroadcaster((s) => { broadcasts.push(s); pending += 1; });
    pending = 1;
    while (pending > 0 && attempts < 100) {
      pending -= 1;
      attempts += 1;
      await report(false);
    }
    assert.ok(attempts <= 3, `loop did not terminate (${attempts} attempts)`);
  });

  test('a real change still broadcasts, and setReady is always called', async () => {
    const { mgr, broadcasts, report } = managerOn(GPU_MODEL);
    await mgr.initialize();
    const readyCalls = [];
    mgr.webgpuAdapter.modelManager.setReady = (r) => readyCalls.push(r);
    broadcasts.length = 0;
    await report(false); await report(false); await report(true); await report(true); await report(false);
    assert.deepStrictEqual(broadcasts.map((s) => s.status), ['loading', 'ready', 'loading']);
    assert.strictEqual(readyCalls.length, 5);
  });

  test('re-selecting the same model always broadcasts, with a new userSelectSeq', async () => {
    const { mgr, broadcasts, report } = managerOn(GPU_MODEL);
    await mgr.initialize();
    assert.strictEqual(mgr.state.userSelectSeq, 0);
    await report(false);
    await report(true);
    assert.strictEqual(mgr.state.userSelectSeq, 0, 'readiness is not a user selection');
    mgr.reportDownloadProgress({ modelId: GPU_MODEL, loaded: 1, total: 2, pct: 50 });
    assert.strictEqual(mgr.state.userSelectSeq, 0, 'progress is not a user selection');
    broadcasts.length = 0;
    await mgr.switchModel(GPU_MODEL);
    await mgr.switchModel(GPU_MODEL);
    assert.deepStrictEqual(broadcasts.map((s) => s.userSelectSeq), [1, 2]);
    mgr._resolveReady();
    assert.strictEqual((await handlers.get('engine:get-state')({})).userSelectSeq, 2);
  });

  test('userSelectSeq continues from a persisted record', async () => {
    const { mgr } = managerOn('local-fast');
    mgr._loadEngineState = () => ({ modelId: 'local-fast', userSelectSeq: 4 });
    await mgr.initialize();
    await mgr.switchModel('local-fast');
    assert.strictEqual(mgr.state.userSelectSeq, 5);
  });
});

describe('Phase 0 marks', () => {
  test('t_ready: GPU marks on the first ready report only, never from restore', async () => {
    logged.length = 0;
    const { mgr, report } = managerOn(GPU_MODEL);
    mgr._loadEngineState = () => ({ modelId: GPU_MODEL, status: 'ready' });
    await mgr.initializeAndSignalReady();
    assert.strictEqual(timing('t_ready').length, 0);
    await report(true); await report(false); await report(true);
    assert.strictEqual(timing('t_ready').length, 1);
    assert.match(timing('t_ready')[0], /ms=\d+ engine=webgpu meaning=model_ready/);
  });

  test('t_ready: a non-GPU engine marks at init completion and says so', async () => {
    logged.length = 0;
    const { mgr } = managerOn('local-fast');
    await mgr.initializeAndSignalReady();
    assert.match(timing('t_ready')[0], /engine=local meaning=init_complete/);
  });

  test('t_switch: superseded and failed GPU loads never report a value', async () => {
    const { mgr, report } = managerOn('local-fast');
    await mgr.initialize();
    logged.length = 0;
    await mgr.switchModel(GPU_MODEL);
    await mgr.switchModel('local-fast');      // supersedes the GPU switch
    await report(true);                       // late report for the abandoned one
    assert.strictEqual(timing('t_switch').length, 1);
    assert.match(timing('t_switch')[0], /engine=local .*meaning=activation_complete/);

    logged.length = 0;
    await mgr.switchModel(GPU_MODEL);
    await report(false);                      // load failed
    await report(true);                       // a later retry: not the switch time
    assert.strictEqual(timing('t_switch').length, 0);

    await mgr.switchModel('local-fast');
    logged.length = 0;
    await mgr.switchModel(GPU_MODEL);
    await report(true);
    assert.match(timing('t_switch')[0], /engine=webgpu .*meaning=model_ready/);
    logged.length = 0;
    await mgr.switchModel(GPU_MODEL);         // already loaded: no report will come
    assert.match(timing('t_switch')[0], /meaning=already_ready/);
  });
});

describe('MP-13 — popup readiness wait', () => {
  function fakeWin() {
    const win = new EventEmitter();
    win.webContents = new EventEmitter();
    return win;
  }

  test('never ready-to-show: gives up at the deadline and removes listeners', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const win = fakeWin();
    const peek = await settled(waitForWindowReady(win, 5000));
    t.mock.timers.tick(4999); await flush();
    assert.strictEqual(peek().done, false);
    t.mock.timers.tick(1); await flush();
    assert.deepStrictEqual(peek().value, { ok: false, reason: 'timeout' });
    assert.strictEqual(win.listenerCount('ready-to-show') + win.listenerCount('closed'), 0);
    assert.strictEqual(win.webContents.listenerCount('did-fail-load'), 0);
  });

  for (const [name, fire, reason] of [
    ['closed', (w) => w.emit('closed'), 'closed'],
    ['load failure', (w) => w.webContents.emit('did-fail-load', {}, -6, 'ERR_FILE_NOT_FOUND', 'u', true), 'load-failed'],
    ['renderer gone', (w) => w.webContents.emit('render-process-gone', {}, { reason: 'crashed' }), 'renderer-gone'],
  ]) {
    test(`${name} settles the wait`, async () => {
      const win = fakeWin();
      const p = waitForWindowReady(win, 60000);
      fire(win);
      assert.deepStrictEqual(await p, { ok: false, reason });
    });
  }

  test('ready-to-show resolves ok; a subframe load failure is ignored', async () => {
    const win = fakeWin();
    const p = waitForWindowReady(win, 60000);
    win.webContents.emit('did-fail-load', {}, -6, 'x', 'u', false);
    win.emit('ready-to-show');
    assert.deepStrictEqual(await p, { ok: true });
  });
});

describe('popup hide', () => {
  // The popup can be hidden mid-countdown (tray click). That must not end the
  // countdown: only countdown:update and a dead renderer do.
  test('hiding the popup does not clear countdownActive', () => {
    const main = require('node:fs').readFileSync(require.resolve('../app/main/main-simple.js'), 'utf8');
    assert.doesNotMatch(main, /popupWindow\.on\('hide'/);
  });
});
