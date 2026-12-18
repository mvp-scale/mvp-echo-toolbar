/** Hotkey auto-repeat (report row 1): Electron registers hotkeys without MOD_NOREPEAT, so a held key repeats the callback. */
const { test, describe } = require('node:test');
const assert = require('node:assert');
const { createLiveTyper } = require('../app/main/live-type/live-typer');
const { acceleratorVk, createHotkeyGate } = require('../app/main/live-type/hotkey');
const { FakeClock, createFakeInjector, flush } = require('./helpers/live-fake');

const X = 0x58;

describe('acceleratorVk', () => {
  test('main key of an Electron accelerator -> Windows VK; unknown -> null', () => {
    assert.strictEqual(acceleratorVk('Ctrl+Alt+X'), 0x58);
    assert.strictEqual(acceleratorVk('CommandOrControl+Alt+z'), 0x5A);
    assert.strictEqual(acceleratorVk('Ctrl+Shift+7'), 0x37);
    assert.strictEqual(acceleratorVk('Alt+F9'), 0x78);
    assert.strictEqual(acceleratorVk('Ctrl+Space'), 0x20);
    assert.strictEqual(acceleratorVk('Ctrl+Alt+PageDown'), 0x22);
    assert.strictEqual(acceleratorVk('Ctrl+Alt+Nonsense'), null);
    assert.strictEqual(acceleratorVk(''), null);
    assert.strictEqual(acceleratorVk(undefined), null);
  });
});

function rig() {
  const clock = new FakeClock();
  const inj = createFakeInjector();
  const logs = [];
  const typer = createLiveTyper({
    injector: inj, settings: () => ({ markerMode: 'braille', enabled: true }),
    setTimer: clock.setTimer, clearTimer: clock.clearTimer, now: clock.now, log: (s) => logs.push(s),
  });
  const gate = createHotkeyGate({
    getVk: () => X, keysDown: () => inj.keysDown(), setTimer: clock.setTimer, clearTimer: clock.clearTimer, now: clock.now,
    log: (s) => logs.push(s),
  });
  // The live branch of the main-process hotkey handler, reduced to its decisions.
  const press = () => {
    const g = gate.accept();
    if (!g.ok) return `ignored:${g.reason}`;
    if (typer.state() === 'starting') return 'ignored:starting';
    if (typer.state() === 'listening') { typer.abort('hotkey'); return 'abort'; }
    typer.start(); return 'start';
  };
  return { clock, inj, typer, gate, press, logs };
}

describe('hotkey gate + live typer', () => {
  test('a held-key repeat during the modifier wait does not abort a starting session; a deliberate press after release toggles it off', async () => {
    const { clock, inj, typer, press } = rig();
    inj.pressKeys([0x11, 0x12, X]); // Ctrl+Alt+X held
    let release;
    inj.waitModifiersReleased = () => new Promise((r) => { release = () => r({ ok: true, waitedMs: 1 }); });
    assert.strictEqual(press(), 'start');
    await flush();
    assert.strictEqual(typer.state(), 'starting');
    // auto-repeat: callbacks every 33 ms after a 500 ms delay, while the key stays physically down
    await clock.advance(500);
    for (let i = 0; i < 20; i++) { assert.strictEqual(press(), 'ignored:held', `repeat ${i}`); await clock.advance(33); }
    assert.strictEqual(typer.state(), 'starting');
    // the user lets go
    inj.releaseKeys([0x11, 0x12, X]);
    await clock.advance(100);
    release();
    await clock.advance(100);
    assert.strictEqual(typer.state(), 'listening');
    assert.match(inj.buf(), /^[\u2800-\u28FF]{4}$/);
    // a deliberate second press toggles it off, and the marker is erased
    inj.pressKeys([0x11, 0x12, X]);
    assert.strictEqual(press(), 'abort'); // the callback arrives on key-down, before the next 50 ms poll
    inj.releaseKeys([0x11, 0x12, X]);
    await clock.advance(200);
    assert.strictEqual(typer.state(), 'paused');
    assert.strictEqual(inj.buf(), '');
  });

  test('a second press right after release is accepted once the floor has passed, and refused inside it', async () => {
    const { clock, inj, press, gate } = rig();
    inj.pressKeys([X]);
    assert.strictEqual(gate.accept().ok, true);
    inj.releaseKeys([X]);
    await clock.advance(40); // release observed
    inj.pressKeys([X]);
    assert.deepStrictEqual(gate.accept(), { ok: false, reason: 'floor' });
    await clock.advance(200);
    assert.strictEqual(gate.accept().ok, true);
    void press;
  });

  test('a key that never reports released does not lock the hotkey forever', async () => {
    const { clock, inj, gate } = rig();
    inj.pressKeys([X]);
    assert.strictEqual(gate.accept().ok, true);
    await clock.advance(6000);
    assert.strictEqual(gate.accept().ok, true);
  });

  test('unknown hotkey key (null VK): only the floor applies', async () => {
    const { clock, inj } = rig();
    const g = createHotkeyGate({ getVk: () => null, keysDown: () => inj.keysDown(), setTimer: clock.setTimer, clearTimer: clock.clearTimer, now: clock.now });
    assert.strictEqual(g.accept().ok, true);
    assert.strictEqual(g.accept().reason, 'floor');
    await clock.advance(200);
    assert.strictEqual(g.accept().ok, true);
  });
});
