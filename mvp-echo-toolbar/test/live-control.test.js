/**
 * live-control.js: one press always stops; a typer failure ends the renderer session too; late reports are harmless.
 * Fakes only. The scenario lines come from the maintainer's real 3.2.6 log (debug.log 12:55-12:56): typer paused on a
 * click while the renderer kept the mic open and every press was routed to "resume".
 */
const { test, describe } = require('node:test');
const assert = require('node:assert');
const { createLiveTyper } = require('../app/main/live-type/live-typer');
const { createLiveControl, START_PENDING_MS, FINISHING_MS } = require('../app/main/live-type/live-control');
const { createHotkeyGate } = require('../app/main/live-type/hotkey');
const { FakeClock, createFakeInjector, flush } = require('./helpers/live-fake');

function rig({ abortOnInput = false } = {}) {
  const clock = new FakeClock();
  const inj = createFakeInjector();
  const logs = []; const sent = []; const liveActive = []; const typing = []; let gateResets = 0;
  let control;
  const typer = createLiveTyper({
    injector: inj, settings: () => ({ markerMode: 'off', enabled: true, abortOnInput }),
    setTimer: clock.setTimer, clearTimer: clock.clearTimer, now: clock.now, log: (s) => logs.push(s),
    isOwn: (fg) => fg.pid === 4242, onFailed: (c) => control.onTyperFailed(c),
  });
  control = createLiveControl({
    typer, sendStop: () => sent.push('stop'), setLiveActive: (a) => liveActive.push(a),
    gate: { reset: () => { gateResets++; } }, setTimer: clock.setTimer, clearTimer: clock.clearTimer,
    setTyping: (on) => typing.push(on), log: (s) => logs.push(s),
  });
  return { clock, inj, typer, control, logs, sent, liveActive, typing, gateResets: () => gateResets };
}
const upd = (c, active = true) => ({ active, committed: c, tentative: '', seq: 1 });
/** What the live hotkey handler does (main-simple.js), minus the readiness checks. */
const press = (r) => {
  if (r.control.exists()) return r.control.stop('hotkey');
  r.control.requestStart();
  return r.typer.start({ hwnd: 'A', pid: 1, processName: 'editor.exe', className: 'TestEditorWindow', elevated: false });
};

describe('one press always stops', () => {
  test('listening: stop ends the typer, tells the renderer, resets liveActive; a late decode types nothing', async () => {
    const r = rig();
    await press(r); await flush();
    r.control.onRendererUpdate(upd('hello'));
    await r.typer.onUpdate(upd('hello')); await flush();
    assert.strictEqual(r.inj.buf(), 'hello');
    const res = await press(r);
    assert.deepStrictEqual(res, { forced: false });
    assert.strictEqual(r.typer.state(), 'idle');
    assert.deepStrictEqual(r.sent, ['stop']);
    assert.deepStrictEqual(r.liveActive, [false]);
    await r.typer.onUpdate(upd('hello and a late chunk')); await flush(); // the renderer's final decode
    assert.strictEqual(r.inj.buf(), 'hello');
  });

  test('THE 3.2.6 SCENARIO: a click and a focus change do not pause; one press stops (it needed four presses over 48 s)', async () => {
    const r = rig();
    await press(r); await flush();
    r.control.onRendererUpdate(upd(''));
    r.inj.pressKeys([0x01]); await r.clock.advance(200); r.inj.releaseKeys([0x01]); // click 0x01
    r.inj.setForeground({ hwnd: 'B' }); await r.clock.advance(200); // focus change
    assert.strictEqual(r.typer.state(), 'listening', 'neither paused the typer');
    await r.typer.onUpdate(upd('still typing')); await flush();
    assert.strictEqual(r.inj.buf('B'), 'still typing');
    await press(r);
    assert.strictEqual(r.typer.state(), 'idle');
    assert.deepStrictEqual(r.sent, ['stop'], 'exactly one stop reached the renderer, from the FIRST press');
  });

  test('paused (abortOnInput): the press stops, it does not resume', async () => {
    const r = rig({ abortOnInput: true });
    await press(r); await flush();
    r.control.onRendererUpdate(upd(''));
    r.inj.pressKeys([0x41]); await r.clock.advance(100);
    assert.strictEqual(r.typer.state(), 'paused');
    await press(r);
    assert.strictEqual(r.typer.state(), 'idle');
    assert.deepStrictEqual(r.sent, ['stop']);
  });

  test('typer idle but renderer session still running: a press ends the renderer session', async () => {
    const r = rig();
    r.control.onRendererUpdate(upd('')); // renderer says active, typer never started
    assert.strictEqual(r.typer.state(), 'idle');
    assert.ok(r.control.exists());
    await press(r);
    assert.deepStrictEqual(r.sent, ['stop']);
  });

  test('starting: a stop press cancels the modifier wait at once and ends the renderer session', async () => {
    const r = rig();
    let cancelled = false;
    r.inj.waitModifiersReleased = (o) => new Promise((resolve) => {
      const t = setInterval(() => { if (o.isCancelled()) { cancelled = true; clearInterval(t); resolve({ ok: false, code: 'cancelled' }); } }, 1);
    });
    const started = press(r);
    await flush();
    assert.strictEqual(r.typer.state(), 'starting');
    await press(r); // second press = stop
    assert.ok(cancelled);
    assert.deepStrictEqual(await started, { ok: false, code: 'aborted' });
    assert.deepStrictEqual(r.sent, ['stop']);
  });

  test('stop is idempotent: a second call while stopping joins the first; after it, nothing is left to stop', async () => {
    const r = rig();
    await press(r); await flush();
    const a = r.control.stop('hotkey');
    const b = r.control.stop('hotkey');
    assert.strictEqual(a, b);
    await a;
    assert.strictEqual(r.sent.length, 1);
    assert.ok(!r.control.exists());
  });

  test('a stopped renderer session that is still finishing keeps "exists" true (a press stops again, never starts over it); its inactive report clears it; a lost report lapses', async () => {
    const r = rig();
    await press(r); await flush();
    r.control.onRendererUpdate(upd('x'));
    await r.control.stop('hotkey');
    assert.ok(r.control.exists(), 'final decode still running');
    r.control.onRendererUpdate(upd('x', false));
    assert.ok(!r.control.exists());
    // lapse
    const r2 = rig();
    await press(r2); await flush();
    r2.control.onRendererUpdate(upd('x'));
    await r2.control.stop('hotkey');
    await r2.clock.advance(FINISHING_MS + 50);
    assert.ok(!r2.control.exists());
  });

  test('a start the renderer never answers stops counting after START_PENDING_MS', async () => {
    const r = rig({});
    r.control.requestStart();
    assert.ok(r.control.exists());
    await r.clock.advance(START_PENDING_MS + 50);
    assert.ok(!r.control.exists());
  });

  test('gate: a hotkey stop leaves the held-key guard alone; any other stop resets it', async () => {
    const r = rig();
    await press(r); await flush();
    await r.control.stop('hotkey');
    assert.strictEqual(r.gateResets(), 0);
    await r.control.stop('typer-error');
    assert.strictEqual(r.gateResets(), 1);
  });

  test('tray: "typing ON" is switched off by a stop', async () => {
    const r = rig();
    await press(r); await flush();
    await r.control.stop('hotkey');
    assert.strictEqual(r.typing.at(-1), false);
  });
});

describe('a typer that cannot type ends the renderer session too', () => {
  test('modifier timeout at start', async () => {
    const r = rig();
    r.inj.waitFails = true;
    await press(r); await flush();
    assert.deepStrictEqual(r.sent, ['stop'], 'never keeps listening with nothing typing');
    assert.ok(r.logs.some((l) => /Live: typing cannot continue \(modifier-timeout\)/.test(l)));
  });

  test('elevated window at start', async () => {
    const r = rig();
    r.inj.setForeground({ elevated: true });
    await r.typer.start(); // typer only: control has no renderer yet
    await flush();
    assert.ok(r.logs.some((l) => /typing cannot continue \(elevated\)/.test(l)));
  });

  test('injector error mid-session', async () => {
    const r = rig();
    await press(r); await flush();
    r.control.onRendererUpdate(upd(''));
    r.inj.typeText = async () => ({ ok: false, code: 'blocked', error: 'blocked', sent: 0 });
    await r.typer.onUpdate(upd('words')); await flush();
    assert.deepStrictEqual(r.sent, ['stop']);
    assert.strictEqual(r.typer.state(), 'idle');
  });

  test('typing disabled in settings is not a failure: the live session (clipboard only) goes on', async () => {
    const clock = new FakeClock();
    const inj = createFakeInjector();
    const sent = [];
    let control;
    const typer = createLiveTyper({
      injector: inj, settings: () => ({ markerMode: 'off', enabled: false }),
      setTimer: clock.setTimer, clearTimer: clock.clearTimer, now: clock.now, onFailed: (c) => control.onTyperFailed(c),
    });
    control = createLiveControl({ typer, sendStop: () => sent.push('stop'), setTimer: clock.setTimer, clearTimer: clock.clearTimer });
    control.requestStart();
    assert.strictEqual((await typer.start()).code, 'disabled');
    assert.deepStrictEqual(sent, []);
  });
});

describe('hotkey gate reset', () => {
  test('reset forgets the hold and the floor', () => {
    const clock = new FakeClock();
    const gate = createHotkeyGate({ getVk: () => 0x58, keysDown: () => [0x58], setTimer: clock.setTimer, clearTimer: clock.clearTimer, now: clock.now });
    assert.strictEqual(gate.accept().ok, true);
    assert.strictEqual(gate.accept().reason, 'held');
    gate.reset();
    assert.strictEqual(gate.accept().ok, true);
  });
});
