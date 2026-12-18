/** 3.2.5: marker OFF by default, per-class policy, paste by class, short-send recovery. Fake injector and clock only (no Windows run). */
const { test, describe } = require('node:test');
const assert = require('node:assert');
const { createLiveTyper } = require('../app/main/live-type/live-typer');
const { BRAILLE_RE } = require('../app/main/live-type/marker');
const { FakeClock, createFakeInjector, flush } = require('./helpers/live-fake');

const WT = { className: 'CASCADIA_HOSTING_WINDOW_CLASS', processName: 'windowsterminal.exe', focusClassName: '' };
const NOTEPAD = { className: 'Notepad', processName: 'notepad.exe', focusClassName: 'RichEditD2DPT' };
const CONSOLE = { className: 'ConsoleWindowClass', processName: 'conhost.exe', focusClassName: '' };
const CHROME = { className: 'Chrome_WidgetWin_1', processName: 'chrome.exe', focusClassName: 'Chrome_RenderWidgetHostHWND' };
const OTHER = { className: 'TestEditorWindow', processName: 'editor.exe', focusClassName: '' };

function rig(cfg = {}, fg = OTHER) {
  const clock = new FakeClock();
  const inj = createFakeInjector();
  inj.setForeground(fg);
  const logs = []; const notes = [];
  const typer = createLiveTyper({
    injector: inj, settings: () => ({ enabled: true, ...cfg }),
    setTimer: clock.setTimer, clearTimer: clock.clearTimer, now: clock.now,
    log: (s) => logs.push(s), notify: (s) => notes.push(s),
  });
  return { clock, inj, typer, logs, notes };
}
const upd = (c, active = true) => ({ active, committed: c, tentative: '', seq: 1 });
const MARKER_CHARS = /[\u2800-\u28FF.:!|]/;

describe('marker OFF by default: the stream is committed words and spaces only', () => {
  for (const [name, fg] of [['Windows Terminal', WT], ['Win11 Notepad', NOTEPAD], ['legacy console', CONSOLE], ['Chrome', CHROME], ['other window', OTHER]]) {
    for (const cfg of [{}, { markerMode: 'off' }, { markerMode: 'auto' }]) {
      test(`${name}, setting ${JSON.stringify(cfg)}: no marker, no Backspace, nothing but words`, async () => {
        const { clock, inj, typer, logs } = rig(cfg, fg);
        await typer.start(); await flush();
        await clock.advance(1200); // a marker would have animated by now
        await typer.onUpdate(upd('hello there')); await flush();
        await clock.advance(1200);
        await typer.onUpdate(upd('hello there my friend')); await flush();
        await clock.advance(600);
        await typer.stop(); await flush();
        assert.strictEqual(inj.stream.filter((s) => s.op === 'bs').length, 0, 'zero Backspaces');
        assert.strictEqual(inj.markerKeystrokes, 0);
        assert.strictEqual(inj.buf(), 'hello there my friend');
        const texts = inj.stream.map((s) => s.text);
        assert.deepStrictEqual(texts.join(''), 'hello there my friend');
        assert.ok(texts.every((t) => /^[a-z ]+$/.test(t)), JSON.stringify(texts));
        assert.ok(!BRAILLE_RE.test(inj.buf()));
        assert.ok(logs.some((l) => /marker=off markerPolicy=none/.test(l)), logs.join('|'));
      });
    }
  }
});

describe('marker switched on explicitly', () => {
  test('ascii in an ordinary window: dot meter, redraws at most 2 a second, never more than 4 Backspaces per redraw', async () => {
    const { clock, inj, typer } = rig({ markerMode: 'ascii' });
    await typer.start(); await flush();
    await clock.advance(3000);
    const draws = inj.typeOpts.filter((o) => o.marker);
    assert.ok(draws.length >= 2 && draws.length <= 1 + 2 * 3, `draws ${draws.length}`);
    assert.ok(draws.every((o) => o.text.length === 4 && /^[ .:!|]{4}$/.test(o.text)));
    assert.ok(inj.stream.filter((s) => s.op === 'bs').every((s) => s.n <= 4));
    await typer.stop(); await flush();
    assert.strictEqual(inj.buf(), '');
  });
  test('words flushed while the 500 ms floor has not passed do not trigger an extra redraw', async () => {
    const { clock, inj, typer } = rig({ markerMode: 'ascii' });
    await typer.start(); await flush();
    for (const t of ['a', 'a b', 'a b c', 'a b c d']) { await typer.onUpdate(upd(t)); await flush(); await clock.advance(50); }
    const draws = inj.typeOpts.filter((o) => o.marker).length;
    assert.strictEqual(draws, 1, 'only the start draw inside the first 500 ms');
  });
  test('braille setting still works in an ordinary window; Windows Terminal and Notepad still get none even then', async () => {
    const a = rig({ markerMode: 'braille' });
    await a.typer.start(); await flush();
    assert.ok(BRAILLE_RE.test(a.inj.buf()));
    for (const fg of [WT, NOTEPAD]) {
      const r = rig({ markerMode: 'braille' }, fg);
      await r.typer.start(); await flush(); await r.clock.advance(1500);
      assert.strictEqual(r.inj.markerKeystrokes, 0);
      assert.strictEqual(r.inj.stream.filter((s) => s.op === 'bs').length, 0);
    }
  });
  test('override map turns the marker on for one class even with the setting off (drawn as ascii); an override can also silence one', async () => {
    const on = rig({ markerMode: 'off', markerPolicyOverrides: { ConsoleWindowClass: 'animate' } }, CONSOLE);
    await on.typer.start(); await flush();
    assert.match(on.inj.buf(), /^[ .:!|]{4}$/);
    assert.match(on.logs.find((l) => /start /.test(l)), /markerPolicy=animate/);
    const off = rig({ markerMode: 'ascii', markerPolicyOverrides: { editor_exe_class: 'none', TestEditorWindow: 'none' } });
    await off.typer.start(); await flush();
    assert.strictEqual(off.inj.markerKeystrokes, 0);
  });
  test("'static' draws once, is erased before the first words and never comes back", async () => {
    const { clock, inj, typer } = rig({ markerMode: 'ascii', markerPolicyOverrides: { TestEditorWindow: 'static' } });
    await typer.start(); await flush();
    await clock.advance(2000);
    assert.strictEqual(inj.typeOpts.filter((o) => o.marker).length, 1);
    await typer.onUpdate(upd('hi there')); await flush();
    await clock.advance(2000);
    assert.strictEqual(inj.buf(), 'hi there');
    assert.strictEqual(inj.typeOpts.filter((o) => o.marker).length, 1);
  });
});

describe('inject mode by class', () => {
  test('auto: Windows Terminal and Win11 Notepad paste; console, Chrome, other windows type; the choice is logged', async () => {
    for (const [fg, mode] of [[WT, 'paste'], [NOTEPAD, 'paste'], [CONSOLE, 'type'], [CHROME, 'type'], [OTHER, 'type']]) {
      const r = rig({}, fg);
      await r.typer.start(); await flush();
      assert.strictEqual(r.typer._session().injectMode, mode, fg.className);
      assert.deepStrictEqual(r.inj.sessions, [{ mode }]);
      assert.ok(r.logs.some((l) => new RegExp(`injectMode=${mode} \\(setting auto\\)`).test(l)));
      await r.typer.onUpdate(upd('hello world')); await flush();
      assert.strictEqual(r.inj.buf(), 'hello world');
      assert.strictEqual(r.inj.stream.some((s) => s.op === 'paste'), mode === 'paste');
    }
  });
  test('the setting wins over the class: type in Notepad, paste in an ordinary window; paste mode never draws a marker', async () => {
    const t = rig({ injectMode: 'type' }, NOTEPAD);
    await t.typer.start(); await flush();
    assert.strictEqual(t.typer._session().injectMode, 'type');
    const p = rig({ injectMode: 'paste', markerMode: 'ascii' });
    await p.typer.start(); await flush(); await p.clock.advance(1500);
    assert.strictEqual(p.typer._session().injectMode, 'paste');
    assert.strictEqual(p.inj.markerKeystrokes, 0, 'marker characters are never pasted');
    assert.ok(p.logs.some((l) => /paste mode, marker off/.test(l)));
  });
  test('the injector session is ended when the live session ends', async () => {
    const r = rig({}, WT);
    await r.typer.start(); await flush();
    await r.typer.stop(); await flush();
    assert.ok(r.inj.ended >= 1);
  });
});

describe('short sends (sent < expected)', () => {
  test('first send short -> the remainder is retried once, paced; all words arrive; nothing dictated is logged', async () => {
    const { inj, typer, logs, notes } = rig();
    await typer.start(); await flush();
    inj.shortNext = [{ accept: 3 }];
    await typer.onUpdate(upd('hello world')); await flush();
    assert.strictEqual(inj.buf(), 'hello world');
    assert.deepStrictEqual(inj.typeOpts.filter((o) => o.paced).map((o) => o.text), ['lo world']);
    assert.ok(logs.some((l) => /short send, accepted 6\/22 events \(3 of 11 chars\); retrying 8 chars paced/.test(l)), logs.join('|'));
    assert.deepStrictEqual(notes, []);
    assert.strictEqual(typer._session().injectMode, 'type');
    assert.ok(!logs.concat(notes).some((l) => /hello|world/.test(l)));
  });
  test('still short after the paced retry -> the session switches to paste for the rest, one notice with lengths only', async () => {
    const { inj, typer, logs, notes } = rig();
    await typer.start(); await flush();
    inj.shortNext = [{ accept: 3 }, { accept: 2 }];
    await typer.onUpdate(upd('hello world')); await flush();
    assert.strictEqual(inj.buf(), 'hello world');
    assert.deepStrictEqual(inj.stream.filter((s) => s.op === 'paste').map((s) => s.text), [' world']);
    assert.strictEqual(typer._session().injectMode, 'paste');
    assert.strictEqual(typer._session().pasteSwitched, true);
    assert.deepStrictEqual(inj.sessions[inj.sessions.length - 1], { mode: 'paste' });
    assert.strictEqual(notes.length, 1);
    assert.match(notes[0], /6 of 11 characters/);
    await typer.onUpdate(upd('hello world again')); await flush();
    assert.strictEqual(inj.buf(), 'hello world again');
    assert.deepStrictEqual(inj.stream.filter((s) => s.op === 'paste').map((s) => s.text), [' world', ' again']);
    assert.strictEqual(notes.length, 1, 'notified once');
    assert.ok(!logs.concat(notes).some((l) => /hello|world|again/.test(l)));
  });
  test('a marker is never part of the short-send recovery (marker draws are not retried)', async () => {
    const { inj, typer } = rig({ markerMode: 'ascii' });
    await typer.start(); await flush();
    inj.shortNext = [{ accept: 1 }];
    await typer.onUpdate(upd('abc def')); await flush();
    assert.ok(inj.typeOpts.filter((o) => o.paced).every((o) => !o.marker));
    assert.strictEqual(inj.buf().replace(/[ .:!|]{4}$/, ''), 'abc def');
  });
});
