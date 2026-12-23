/** The live typer with a panel (pinWindow): words go to the target window only; nothing said is lost. */
const { test, describe } = require('node:test');
const assert = require('node:assert');
const { createLiveTyper } = require('../app/main/live-type/live-typer');
const { createLiveFinish } = require('../app/main/live-finish');
const { createLiveControl, FINISHING_MS, LATE_MS } = require('../app/main/live-type/live-control');
const { FakeClock, createFakeInjector, flush } = require('./helpers/live-fake');

const OWN = { hwnd: 'T', pid: 4242, className: 'Chrome_WidgetWin_1', processName: 'mvp-echo toolbar.exe' };
const BAR = { hwnd: 'S', pid: 9, className: 'Shell_TrayWnd', processName: 'explorer.exe' };
const A = { hwnd: 'A', pid: 1, className: 'TestEditorWindow', processName: 'editor.exe' };
const B = { hwnd: 'B', pid: 2, className: 'Other', processName: 'other.exe' };

function rig() {
  const clock = new FakeClock(); const inj = createFakeInjector(); const logs = []; const failed = [];
  const typer = createLiveTyper({
    injector: inj, settings: () => ({ markerMode: 'off', enabled: true }),
    setTimer: clock.setTimer, clearTimer: clock.clearTimer, now: clock.now, log: (s) => logs.push(s),
    isOwn: (fg) => fg.pid === 4242, pinWindow: () => true, canTarget: (fg) => fg.className !== 'Shell_TrayWnd', onFailed: (c) => failed.push(c),
  });
  const say = async (committed, active = true) => { await typer.onUpdate({ active, committed, tentative: '', seq: 1 }); await flush(); };
  return { clock, inj, typer, logs, failed, say };
}
async function listening(first = 'hello') { const r = rig(); await r.typer.start({ ...A, elevated: false }); await r.say(first); return r; }

describe('target window', () => {
  test('another window in front gets nothing; back in the target the waiting words arrive in order', async () => {
    const r = await listening();
    r.inj.setForeground(B);
    await r.say('hello big'); await r.say('hello big world'); await r.clock.advance(300);
    assert.strictEqual(r.inj.buf('B'), '');
    const s = await r.typer.look();
    assert.deepStrictEqual([s.paused, s.why, s.typed, s.target.hwnd, s.front.hwnd], [true, 'other-window', 5, 'A', 'B']);
    r.inj.setForeground(A); await r.clock.advance(100);
    assert.strictEqual(r.inj.buf('A'), 'hello big world');
    assert.strictEqual((await r.typer.look()).paused, false);
  });

  test('a pause is seen before there is any word to hold', async () => {
    const r = await listening();
    r.inj.setForeground(B);
    assert.strictEqual((await r.typer.look()).paused, true);
  });

  test('"Type in B": the waiting words go there without a leading space, later words follow, A is now the other window', async () => {
    const r = await listening();
    r.inj.setForeground(B); await r.say('hello big');
    assert.deepStrictEqual(await r.typer.retarget('B'), { ok: true });
    await r.say('hello big world');
    assert.strictEqual(r.inj.buf('B'), 'big world');
    r.inj.setForeground(A); await r.say('hello big world again'); await r.clock.advance(100);
    assert.strictEqual(r.inj.buf('A'), 'hello');
  });

  test('"Type in" is refused when the window changed since it was offered, or cannot be typed into', async () => {
    const r = await listening();
    r.inj.setForeground({ ...B, hwnd: 'C' });
    assert.strictEqual((await r.typer.retarget('B')).code, 'window-changed');
    r.inj.setForeground(OWN); assert.strictEqual((await r.typer.retarget('T')).code, 'own-window');
    r.inj.setForeground(BAR); assert.strictEqual((await r.typer.retarget('S')).code, 'shell');
    r.inj.setForeground({ ...B, elevated: true }); assert.strictEqual((await r.typer.retarget('B')).code, 'elevated');
    await r.typer.stop();
    assert.strictEqual((await r.typer.retarget('B')).code, 'not-listening');
  });

  test('started from the tray menu (taskbar or our own window in front): the first real window becomes the target', async () => {
    for (const from of [BAR, OWN]) {
      const r = rig(); r.inj.setForeground(from);
      await r.typer.start({ ...from, elevated: false }); await r.say('hi');
      assert.strictEqual((await r.typer.look()).target, null);
      assert.strictEqual(r.inj.stream.length, 0);
      r.inj.setForeground(B);
      assert.strictEqual((await r.typer.look()).target.hwnd, 'B');
      await r.clock.advance(100);
      assert.strictEqual(r.inj.buf('B'), 'hi');
    }
  });

  test('words settled while the hotkey is still held down at the start are typed once it is up', async () => {
    const r = rig(); let up;
    r.inj.waitModifiersReleased = () => new Promise((res) => { up = () => res({ ok: true }); });
    const started = r.typer.start({ ...A, elevated: false }); await flush();
    await r.say(''); await r.say('early words'); up(); await started; await r.clock.advance(100);
    assert.strictEqual(r.inj.buf('A'), 'early words');
  });

  test('a new session has a new target', async () => {
    const r = await listening();
    await r.say('hello', false);
    r.inj.setForeground(B); await r.say(''); await r.typer.start({ ...B, elevated: false }); await r.say('next');
    assert.strictEqual(r.inj.buf('B'), 'next');
  });

  test('a held key is reported while words wait for it', async () => {
    const r = await listening();
    r.inj.pressKeys([0x11]); await r.say('hello you');
    assert.strictEqual((await r.typer.look()).keyHeld, true);
    r.inj.releaseKeys([0x11]); await r.clock.advance(100);
    assert.strictEqual((await r.typer.look()).keyHeld, false);
    assert.strictEqual(r.inj.buf('A'), 'hello you');
  });
});

describe('leftover words', () => {
  function finishing(r, { refuse = 0 } = {}) {
    const clip = { text: 'before', writes: 0 }; const results = [];
    const clipboard = { writeText: (t) => { clip.writes++; if (refuse-- > 0) throw new Error('busy'); clip.text = t; }, readText: () => clip.text };
    const finish = createLiveFinish({ typer: r.typer, clipboard, onResult: (x) => results.push(x), sleep: async () => {}, log: (s) => r.logs.push(s) });
    const end = (committed) => { const v = { active: false, committed, tentative: '', seq: 9 }; return finish.end(v, r.typer.onUpdate(v)); };
    return { clip, results, finish, end };
  }

  test('everything typed: nothing is copied and the usual copy goes through unchanged', async () => {
    const r = await listening(); const f = finishing(r);
    r.typer.drain(); await f.end('hello world');
    assert.deepStrictEqual([f.results, f.clip.text, r.inj.buf('A')], [[{ count: 0, ok: true }], 'before', 'hello world']);
    assert.strictEqual(f.finish.textFor('hello world'), 'hello world');
  });

  test('stopped while paused: only the waiting words, and the page\'s one later copy keeps them there', async () => {
    const r = await listening(); const f = finishing(r);
    r.inj.setForeground(B); await r.say('hello big');
    r.typer.drain(); await f.end('hello big world ');
    assert.deepStrictEqual(f.results, [{ count: 2, ok: true }]);
    assert.strictEqual(f.clip.text, 'big world');
    assert.strictEqual(f.finish.textFor('hello big world'), 'big world');
    assert.strictEqual(f.finish.textFor('hello big world'), 'hello big world', 'a copy by hand afterwards is the whole text');
    assert.strictEqual(r.inj.buf('B'), '');
    assert.ok(!r.logs.some((l) => /big|world/.test(l)));
  });

  test('a blank end (microphone lost), a second stop and a typer that failed all keep the words', async () => {
    let r = await listening(); let f = finishing(r);
    r.inj.setForeground(B); await r.say('hello big'); await f.end('');
    assert.strictEqual(f.clip.text, 'big');
    r = await listening(); f = finishing(r);
    r.inj.setForeground(B); r.typer.drain(); await r.typer.stop('hotkey'); await f.end('hello late words');
    assert.strictEqual(f.clip.text, 'late words');
    r = await listening(); f = finishing(r);
    r.inj.failAt = r.inj.calls + 2; await r.say('hello refused');
    assert.deepStrictEqual(r.failed, ['blocked']);
    await f.end('hello refused here');
    assert.strictEqual(f.clip.text, 'refused here');
  });

  test('a slow last decode and another press: nothing starts over it, and every waiting word is copied', async () => {
    const r = await listening('one two'); const f = finishing(r); const sent = [];
    const control = createLiveControl({ typer: r.typer, sendStop: () => sent.push('stop'), setTimer: r.clock.setTimer, clearTimer: r.clock.clearTimer });
    control.onRendererUpdate({ active: true });
    r.inj.setForeground(B); await r.say('one two three four');
    await control.stop('hotkey');
    await r.clock.advance(FINISHING_MS + 100);
    assert.strictEqual(r.typer.state(), 'idle');
    assert.ok(control.exists(), 'its words are still to come: a press may only repeat the stop');
    await control.stop('hotkey'); assert.deepStrictEqual(sent, ['stop', 'stop']);
    control.onRendererUpdate({ active: false }); await f.end('one two three four five six');
    assert.strictEqual(f.clip.text, 'three four five six');
    assert.ok(!control.exists());
    control.onRendererUpdate({ active: true }); await control.stop('panel');
    r.clock.t += LATE_MS; await r.clock.advance(FINISHING_MS + 100); r.clock.t += LATE_MS; await r.clock.advance(20);
    assert.ok(!control.exists(), 'but not for ever');
  });

  test('part of a chunk landed, then a key was held: the rest follows once, without a gap or a repeat', async () => {
    const r = await listening('hello'); let first = true; const send = r.inj.typeText;
    r.inj.typeText = async (text, o) => {
      if (first) { first = false; r.inj.shortNext = [{ accept: 4 }]; const x = await send(text, o); r.inj.pressKeys([0x11]); return x; }
      return send(text, o);
    };
    await r.say('hello wonderful'); r.inj.releaseKeys([0x11]); await r.clock.advance(200);
    assert.strictEqual(r.inj.buf('A'), 'hello wonderful');
  });

  test('a busy clipboard is retried; one that stays busy is reported, and Try again works', async () => {
    let r = await listening(); let f = finishing(r, { refuse: 3 });
    r.inj.setForeground(B); await f.end('hello big');
    assert.deepStrictEqual(f.results, [{ count: 1, ok: true }]);
    r = await listening(); f = finishing(r, { refuse: 5 });
    r.inj.setForeground(B); await f.end('hello big');
    assert.deepStrictEqual(f.results, [{ count: 1, ok: false }]);
    await f.finish.retry();
    assert.deepStrictEqual([f.results.at(-1), f.clip.text], [{ count: 1, ok: true }, 'big']);
  });

  test('leftovers are answered once and never leak into the next session; quitting writes them', async () => {
    const r = await listening(); const f = finishing(r);
    r.inj.setForeground(B); await r.say('hello big');
    f.finish.flushOnQuit();
    assert.strictEqual(f.clip.text, 'big');
    assert.strictEqual(r.typer.takeLeftover(), '');
    f.finish.begin(); await f.finish.retry();
    assert.strictEqual(f.clip.writes, 1);
  });

  test('a ten minute pause loses nothing', async () => {
    const r = await listening(); r.inj.setForeground(B);
    const long = `hello ${'word '.repeat(2400)}end`;
    await r.say(long); r.inj.setForeground(A); await r.clock.advance(100);
    assert.strictEqual(r.inj.buf('A'), long);
  });
});
