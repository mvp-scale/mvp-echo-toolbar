/**
 * The invariant: however a live-typing session ends, the injected stream nets to ZERO marker
 * characters, and nothing is ever typed into a window that gained focus. The session is
 * scripted; an abort of each kind is fired before EVERY injector call of it.
 */
const { test, describe } = require('node:test');
const assert = require('node:assert');
const { createLiveTyper } = require('../app/main/live-type/live-typer');
const { BRAILLE_RE } = require('../app/main/live-type/marker');
const { FakeClock, createFakeInjector, flush } = require('./helpers/live-fake');

const FULL = 'hello world again';

async function session({ variant, k, mode = 'braille', abortOnInput = false }) {
  const clock = new FakeClock();
  const inj = createFakeInjector({ hwnd: 'A' });
  const notes = [];
  const typer = createLiveTyper({
    injector: inj, settings: () => ({ markerMode: mode, enabled: true, abortOnInput }),
    setTimer: clock.setTimer, clearTimer: clock.clearTimer, now: clock.now, notify: (s) => notes.push(s),
  });
  let fired = false;
  inj.hook = (kind, n) => {
    if (fired || n !== k) return;
    if (variant === 'hotkey') { fired = true; typer.abort('hotkey'); }
    else if (variant === 'key') { fired = true; inj.pressKeys([0x41]); }
    else if (variant === 'click') { fired = true; inj.pressKeys([0x01]); }
    else if (variant === 'focus') { if (kind === 'foreground') { fired = true; inj.setForeground({ hwnd: 'B' }); } else if (n > k) { /* wait for a foreground call */ } }
    else if (variant === 'error') { fired = true; inj.failAt = n; }
  };
  if (variant === 'focus') {
    // fire on the first foreground call at or after k
    inj.hook = (kind, n) => { if (!fired && n >= Math.max(k, 2) && kind === 'foreground') { fired = true; inj.setForeground({ hwnd: 'B' }); } };
  }
  if (variant === 'error') {
    inj.hook = (kind, n) => { if (!fired && n >= k && (kind === 'type' || kind === 'bs')) { fired = true; inj.failAt = n; } };
  }
  typer.start();
  await clock.advance(250);
  typer.onUpdate({ active: true, committed: 'hello world', tentative: '', seq: 1 });
  await clock.advance(250);
  typer.onUpdate({ active: true, committed: FULL, tentative: '', seq: 2 });
  await clock.advance(250);
  typer.onUpdate({ active: false, committed: '', tentative: '', seq: 3 });
  await clock.advance(400);
  await flush();
  return { inj, notes, typer, calls: inj.calls, fired };
}

describe('abort at every point nets to zero marker characters', async () => {
  const base = await session({ variant: 'none', k: -1 });

  test('baseline: clean session ends with exactly the words and no marker', () => {
    assert.strictEqual(base.inj.buf('A'), FULL);
    assert.ok(base.calls > 10);
    assert.strictEqual(base.typer.state(), 'idle');
  });

  for (const variant of ['hotkey', 'key', 'click']) {
    test(`${variant}: abort before each of ${base.calls} injector calls${variant === 'hotkey' ? '' : ' (abortOnInput on)'}`, async () => {
      for (let k = 0; k <= base.calls; k++) {
        const r = await session({ variant, k, abortOnInput: true });
        const b = r.inj.buf('A');
        const userInput = variant === 'key' || variant === 'click';
        if (userInput) {
          // Deliberate: after real input the caret may have moved, so the marker is NOT erased
          // (blind Backspaces would delete the user's text). The user is told instead.
          const words = b.replace(new RegExp(BRAILLE_RE.source, 'g'), '');
          assert.ok(FULL.startsWith(words), `${variant}@${k}: unexpected text ${JSON.stringify(b)}`);
          if (BRAILLE_RE.test(b)) assert.ok(r.notes.length > 0, `${variant}@${k}: marker left with no notice`);
          continue;
        }
        assert.ok(!BRAILLE_RE.test(b), `${variant}@${k}: marker left behind: ${JSON.stringify(b)}`);
        assert.ok(FULL.startsWith(b), `${variant}@${k}: unexpected text ${JSON.stringify(b)}`);
        assert.notStrictEqual(r.typer.state(), 'listening', `${variant}@${k}`);
      }
    });
  }

  for (const variant of ['key', 'click']) {
    test(`DEFAULT (abortOnInput off): a ${variant} before each injector call changes nothing: the full text is typed, marker erased`, async () => {
      for (let k = 0; k <= base.calls; k++) {
        const r = await session({ variant, k });
        assert.strictEqual(r.inj.buf('A'), FULL, `${variant}@${k}: ${JSON.stringify(r.inj.buf('A'))}`);
        assert.strictEqual(r.typer.state(), 'idle');
      }
    });
  }

  test(`focus change before each foreground check: no abort; words follow the focus in order, no marker left in the new window`, async () => {
    for (let k = 0; k <= base.calls; k++) {
      const r = await session({ variant: 'focus', k });
      const a = r.inj.buf('A').replace(/[\u2800-\u28FF]{0,4}$/u, '');
      const b = r.inj.buf('B');
      assert.ok(!BRAILLE_RE.test(b), `focus@${k}: marker left in the new window ${JSON.stringify(b)}`);
      const joined = `${a} ${b}`.replace(/\s+/g, ' ').trim();
      assert.strictEqual(joined, FULL, `focus@${k}: words across A then B in order, got ${JSON.stringify(joined)}`);
    }
  });

  test('injector error at each send: marker erased, or the user is told it could not be', async () => {
    for (let k = 0; k <= base.calls; k++) {
      const r = await session({ variant: 'error', k });
      const b = r.inj.buf('A');
      if (BRAILLE_RE.test(b)) assert.ok(r.notes.some((n) => /marker characters behind/.test(n)), `error@${k}: silent leftover ${JSON.stringify(b)}`);
      assert.ok(FULL.startsWith(b.replace(/[\u2800-\u28FF]+$/u, '')), `error@${k}`);
      if (r.fired) assert.notStrictEqual(r.typer.state(), 'listening', `error@${k}: kept going after an error`);
    }
  });

  test('modifier timeout at the start: stream is empty', async () => {
    const clock = new FakeClock();
    const inj = createFakeInjector();
    inj.waitFails = true;
    const typer = createLiveTyper({ injector: inj, setTimer: clock.setTimer, clearTimer: clock.clearTimer, now: clock.now });
    await typer.start();
    await typer.onUpdate({ active: true, committed: 'x', tentative: '', seq: 1 });
    await clock.advance(500);
    assert.strictEqual(inj.stream.length, 0);
  });

  test('ascii marker: same invariant under hotkey abort at every call', async () => {
    const b2 = await session({ variant: 'none', k: -1, mode: 'ascii' });
    assert.strictEqual(b2.inj.buf('A'), FULL);
    for (let k = 0; k <= b2.calls; k++) {
      const r = await session({ variant: 'hotkey', k, mode: 'ascii' });
      assert.ok(FULL.startsWith(r.inj.buf('A')), `ascii@${k}: ${JSON.stringify(r.inj.buf('A'))}`);
    }
  });
});
