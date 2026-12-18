const { test, describe } = require('node:test');
const assert = require('node:assert');
const { createLiveTyper } = require('../app/main/live-type/live-typer');
const { BRAILLE_RE, brailleFrame } = require('../app/main/live-type/marker');
const { FakeClock, createFakeInjector, flush } = require('./helpers/live-fake');

function rig({ settings, hwnd, abortOnInput = false, isOwn, holdMaxChars } = {}) {
  const clock = new FakeClock();
  const inj = createFakeInjector({ hwnd });
  const logs = []; const notes = []; const failed = []; const states = [];
  const typer = createLiveTyper({
    injector: inj, settings: settings || (() => ({ markerMode: 'braille', enabled: true, abortOnInput })),
    setTimer: clock.setTimer, clearTimer: clock.clearTimer, now: clock.now,
    log: (s) => logs.push(s), notify: (s) => notes.push(s),
    onFailed: (c) => failed.push(c), onState: (s) => states.push(s),
    ...(isOwn ? { isOwn } : {}), ...(holdMaxChars ? { holdMaxChars } : {}),
  });
  return { clock, inj, typer, logs, notes, failed, states };
}
const upd = (c, active = true) => ({ active, committed: c, tentative: '', seq: 1 });

describe('live typer: order and text', () => {
  test('start draws one marker frame; frames advance every 500 ms (2 redraws a second at most), each erased with exactly 4 BS', async () => {
    const { clock, inj, typer } = rig();
    await typer.start(); await flush();
    assert.deepStrictEqual(inj.stream, [{ op: 'text', text: brailleFrame(0) }]);
    await clock.advance(1050);
    const ops = inj.stream.map((s) => s.op);
    assert.deepStrictEqual(ops, ['text', 'bs', 'text', 'bs', 'text']);
    assert.ok(inj.stream.filter((s) => s.op === 'bs').every((s) => s.n === 4));
    assert.strictEqual([...inj.buf()].length, 4);
    assert.strictEqual(inj.buf(), brailleFrame(2));
  });

  test('ORDER: marker erased, words typed, marker redrawn; marker is always last', async () => {
    const { clock, inj, typer } = rig();
    await typer.start(); await flush();
    const before = inj.stream.length;
    await typer.onUpdate(upd('hello world')); await flush();
    let s = inj.stream.slice(before);
    // the redraw after the words waits for the 500 ms floor (2 redraws a second at most)
    assert.deepStrictEqual(s.map((x) => x.op), ['bs', 'text']);
    assert.strictEqual(s[0].n, 4);
    assert.strictEqual(s[1].text, 'hello world');
    await clock.advance(600);
    s = inj.stream.slice(before);
    assert.deepStrictEqual(s.map((x) => x.op), ['bs', 'text', 'text']);
    assert.ok(BRAILLE_RE.test(s[2].text));
    assert.match(inj.buf(), /^hello world[\u2800-\u28FF]{4}$/);
  });

  test('delta and spacing: one space between chunks, none before the first; no retyping', async () => {
    const { inj, typer } = rig();
    await typer.start(); await flush();
    await typer.onUpdate(upd('hello')); await flush();
    await typer.onUpdate(upd('hello')); await flush();
    await typer.onUpdate(upd('hello there friend')); await flush();
    await typer.onUpdate(upd('hello there friend  again')); await flush();
    const typed = inj.stream.filter((s) => s.op === 'text' && !BRAILLE_RE.test(s.text)).map((s) => s.text);
    assert.deepStrictEqual(typed, ['hello', ' there friend', ' again']);
    await typer.stop(); await flush();
    assert.strictEqual(inj.buf(), 'hello there friend again');
  });

  test('append-only: a rewrite types nothing, never backspaces user text, is counted in the log', async () => {
    const { inj, typer, logs } = rig();
    await typer.start(); await flush();
    await typer.onUpdate(upd('hello world')); await flush();
    const n = inj.stream.length;
    await typer.onUpdate(upd('hullo world and more')); await flush();
    assert.strictEqual(inj.stream.length, n);
    assert.ok(logs.some((l) => /rewritten, nothing typed \(skipped 1\)/.test(l)));
    assert.ok(!logs.some((l) => l.includes('hullo') || l.includes('hello')), 'no dictated text in logs');
  });

  test('inactive update ends the session: marker erased, words kept', async () => {
    const { inj, typer } = rig();
    await typer.start(); await flush();
    await typer.onUpdate(upd('done now')); await flush();
    await typer.onUpdate(upd('', false)); await flush();
    assert.strictEqual(inj.buf(), 'done now');
    assert.strictEqual(typer.state(), 'idle');
  });

  test('disabled setting: nothing is typed', async () => {
    const { inj, typer } = rig({ settings: () => ({ markerMode: 'auto', enabled: false }) });
    const r = await typer.start();
    assert.strictEqual(r.code, 'disabled');
    assert.strictEqual(inj.stream.length, 0);
  });

  test('ascii mode in a legacy console draws the dot meter', async () => {
    const { inj, typer } = rig({ settings: () => ({ markerMode: 'ascii', enabled: true }) });
    inj.setForeground({ className: 'ConsoleWindowClass' });
    await typer.start(); await flush();
    assert.ok(!BRAILLE_RE.test(inj.buf()));
    assert.strictEqual(inj.buf().length, 4);
  });
});

describe('live typer: safety', () => {
  test('modifier timeout: nothing typed, user told, idle', async () => {
    const { inj, typer, notes } = rig();
    inj.waitFails = true;
    const r = await typer.start(); await flush();
    assert.strictEqual(r.code, 'modifier-timeout');
    assert.strictEqual(inj.stream.length, 0);
    assert.strictEqual(typer.state(), 'idle');
    assert.strictEqual(notes.length, 1);
  });

  test('elevated foreground: notice once, nothing typed', async () => {
    const { inj, typer, notes } = rig();
    inj.setForeground({ elevated: true });
    await typer.start(); await flush();
    await typer.start(); await flush();
    assert.strictEqual(inj.stream.length, 0);
    assert.strictEqual(notes.length, 1);
  });

  test('abortOnInput=true (opt-in): a real key press aborts and pauses WITHOUT erasing (caret may have moved); user is told; start() resumes', async () => {
    const { clock, inj, typer, notes } = rig({ abortOnInput: true });
    await typer.start(); await flush();
    await clock.advance(100);
    inj.pressKeys([0x41]);
    await clock.advance(100);
    assert.strictEqual(typer.state(), 'paused');
    assert.strictEqual([...inj.buf()].length, 4, 'marker left, not blind-erased');
    assert.ok(notes.length > 0, 'the user is told');
    await typer.onUpdate(upd('ignored while paused')); await flush();
    assert.strictEqual([...inj.buf()].length, 4);
    inj.releaseKeys([0x41]);
    await typer.start(); await flush();
    assert.strictEqual(typer.state(), 'listening');
    assert.strictEqual([...inj.buf()].length, 8, 'a fresh marker is drawn; the old one stays until the user deletes it');
  });

  test('abortOnInput=true (opt-in): a mouse click aborts; a lone modifier and a baseline key do not', async () => {
    const { clock, inj, typer } = rig({ abortOnInput: true });
    inj.pressKeys([0x58]); // X still held from the hotkey
    await typer.start(); await flush();
    inj.pressKeys([0x11]);
    await clock.advance(200);
    assert.strictEqual(typer.state(), 'listening');
    inj.releaseKeys([0x11]);
    inj.pressKeys([0x01]);
    await clock.advance(100);
    assert.strictEqual(typer.state(), 'paused');
    assert.strictEqual([...inj.buf()].length, 4, 'click: marker not blind-erased');
  });

  test('abort while Ctrl is held: the erase waits for the release (Ctrl+Backspace would delete a word)', async () => {
    const { clock, inj, typer } = rig();
    await typer.start(); await flush();
    inj.pressKeys([0x11]);
    inj.hook = (kind) => { if (kind === 'wait') inj.releaseKeys([0x11]); };
    typer.abort('hotkey');
    await clock.advance(100);
    assert.strictEqual(inj.buf(), '');
  });

  test('never injects while a modifier is held: words wait, then go out after release', async () => {
    const { clock, inj, typer } = rig();
    await typer.start(); await flush();
    inj.pressKeys([0x12]); // Alt pressed mid-session
    await typer.onUpdate(upd('words')); await flush();
    await clock.advance(400);
    assert.ok(!inj.buf().includes('words'));
    assert.strictEqual(typer.state(), 'listening');
    inj.releaseKeys([0x12]);
    await clock.advance(200);
    assert.match(inj.buf(), /^words[\u2800-\u28FF]{4}$/);
  });

  // ── 3.2.7: no abort on input, follow the focus, hold in our own window, one stop ──
  test('DEFAULT: a click or a key during listening neither pauses nor stops typing (marker off: nothing to protect)', async () => {
    const { clock, inj, typer, logs } = rig({ settings: () => ({ markerMode: 'off', enabled: true }) });
    await typer.start(); await flush();
    await typer.onUpdate(upd('first words')); await flush();
    inj.pressKeys([0x01]); await clock.advance(200); inj.releaseKeys([0x01]);
    assert.strictEqual(typer.state(), 'listening', 'a click does not pause');
    inj.pressKeys([0x41]); await clock.advance(200);
    assert.strictEqual(typer.state(), 'listening', 'a key does not pause');
    await typer.onUpdate(upd('first words and more')); await flush();
    await clock.advance(200);
    inj.releaseKeys([0x41]);
    assert.strictEqual(inj.buf(), 'first words and more');
    assert.ok(!logs.some((l) => /aborted|paused/.test(l)), logs.join('|'));
    assert.deepStrictEqual(inj.stream.filter((x) => x.op === 'bs'), [], 'no Backspace was ever sent');
  });

  test('follow the focus: each chunk goes to whatever window has the foreground now; no pause on a focus change', async () => {
    const { clock, inj, typer, logs } = rig({ settings: () => ({ markerMode: 'off', enabled: true }) });
    await typer.start(); await flush();
    await typer.onUpdate(upd('alpha')); await flush();
    inj.setForeground({ hwnd: 'B' });
    await clock.advance(100);
    assert.strictEqual(typer.state(), 'listening');
    await typer.onUpdate(upd('alpha beta')); await flush();
    assert.strictEqual(inj.buf('A'), 'alpha');
    assert.strictEqual(inj.buf('B'), 'beta'.replace(/^/, ' '));
    assert.ok(logs.some((l) => /following focus to class=/.test(l)));
  });

  const OWN = { hwnd: 'T', processName: 'mvp-echo toolbar.exe', pid: 4242 };
  const isOwn = (fg) => fg.pid === 4242;

  test('own window: text is HELD (nothing typed), delivered in order when a valid window returns; lengths only in the log', async () => {
    const { clock, inj, typer, logs } = rig({ isOwn, settings: () => ({ markerMode: 'off', enabled: true }) });
    inj.setForeground(OWN);
    await typer.start({ ...OWN, className: 'Chrome_WidgetWin_1', elevated: false }); await flush();
    assert.strictEqual(typer.state(), 'listening', 'an own-window snapshot still starts, in hold');
    await typer.onUpdate(upd('secret one')); await flush();
    await typer.onUpdate(upd('secret one secret two')); await flush();
    await clock.advance(300);
    assert.strictEqual(inj.stream.length, 0, 'nothing typed into our own window');
    assert.strictEqual(typer.held(), 'secret one secret two'.length);
    assert.ok(logs.some((l) => /holding \d+ chars \(foreground is own-window\)/.test(l)));
    inj.setForeground({ hwnd: 'N', pid: 7, processName: 'notepad.exe', className: 'TestEditorWindow' });
    await clock.advance(200);
    assert.strictEqual(inj.buf('N'), 'secret one secret two', 'delivered in order');
    assert.strictEqual(typer.held(), 0);
    assert.ok(logs.some((l) => /hold released, delivered 21 chars/.test(l)));
    assert.ok(!logs.some((l) => /secret/.test(l)), 'no dictated text in logs');
  });

  test('a marker setting never types a marker into our own window', async () => {
    const { inj, typer, logs } = rig({ isOwn: (fg) => fg.pid === 4242 });
    inj.setForeground({ hwnd: 'T', pid: 4242, processName: 'mvp-echo toolbar.exe' });
    await typer.start({ hwnd: 'T', pid: 4242, processName: 'mvp-echo toolbar.exe', className: 'TestEditorWindow', elevated: false }); await flush();
    assert.strictEqual(inj.stream.length, 0);
    assert.ok(logs.some((l) => /started in our own window, marker off/.test(l)));
  });

  test('elevated and unreadable foregrounds are held too, not an abort', async () => {
    const { clock, inj, typer } = rig({ settings: () => ({ markerMode: 'off', enabled: true }) });
    await typer.start(); await flush();
    inj.setForeground({ hwnd: 'E', elevated: true });
    await typer.onUpdate(upd('held words')); await flush();
    inj.setForeground({ hwnd: '0', elevated: null });
    await clock.advance(200);
    assert.strictEqual(inj.stream.length, 0);
    assert.strictEqual(typer.state(), 'listening');
    inj.setForeground({ hwnd: 'A', elevated: false });
    await clock.advance(200);
    assert.strictEqual(inj.buf('A'), 'held words');
  });

  test('hold is bounded: the oldest text is dropped past the limit, the newest kept in order', async () => {
    const { clock, inj, typer, logs } = rig({ isOwn, holdMaxChars: 20, settings: () => ({ markerMode: 'off', enabled: true }) });
    await typer.start(); await flush();
    inj.setForeground(OWN);
    await typer.onUpdate(upd('aaaa bbbb cccc dddd eeee ffff gggg')); await flush();
    assert.ok(typer.held() <= 20);
    assert.ok(logs.some((l) => /hold limit reached, dropped the oldest \d+ chars \(20 kept\)/.test(l)));
    inj.setForeground({ hwnd: 'A', pid: 1 });
    await clock.advance(200);
    assert.ok(inj.buf('A').endsWith('gggg') && inj.buf('A').length <= 20, inj.buf('A'));
  });

  test('stop discards the hold: nothing is typed afterwards, even when a valid window returns', async () => {
    const { clock, inj, typer } = rig({ isOwn, settings: () => ({ markerMode: 'off', enabled: true }) });
    await typer.start(); await flush();
    inj.setForeground(OWN);
    await typer.onUpdate(upd('never typed')); await flush();
    await typer.stop();
    inj.setForeground({ hwnd: 'A', pid: 1 });
    await clock.advance(500);
    assert.strictEqual(inj.stream.length, 0);
    assert.strictEqual(typer.held(), 0);
  });
});

describe('live typer: one idempotent stop', () => {
  test('works from every state: starting (cancels the modifier wait at once), listening, paused, idle (twice)', async () => {
    // starting
    let r = rig();
    let cancelledSeen = false;
    r.inj.waitModifiersReleased = (o) => new Promise((resolve) => {
      const t = setInterval(() => { if (o && o.isCancelled && o.isCancelled()) { cancelledSeen = true; clearInterval(t); resolve({ ok: false, code: 'cancelled' }); } }, 1);
    });
    const started = r.typer.start();
    await flush();
    assert.strictEqual(r.typer.state(), 'starting');
    const res = await r.typer.stop();
    assert.deepStrictEqual(res, { forced: false });
    assert.strictEqual(r.typer.state(), 'idle');
    assert.deepStrictEqual(await started, { ok: false, code: 'aborted' });
    assert.ok(cancelledSeen, 'the modifier wait was told to cancel');
    assert.deepStrictEqual(r.failed, [], 'a stop is not a failure');
    // listening
    r = rig(); await r.typer.start(); await flush();
    await r.typer.stop(); assert.strictEqual(r.typer.state(), 'idle');
    // paused
    r = rig({ abortOnInput: true }); await r.typer.start(); await flush();
    r.inj.pressKeys([0x41]); await r.clock.advance(100);
    assert.strictEqual(r.typer.state(), 'paused');
    await r.typer.stop(); assert.strictEqual(r.typer.state(), 'idle');
    // idle, twice
    await r.typer.stop(); await r.typer.stop(); assert.strictEqual(r.typer.state(), 'idle');
  });

  test('epoch bump: queued typing and late updates after stop type nothing; timers are cleared', async () => {
    const { clock, inj, typer } = rig({ settings: () => ({ markerMode: 'off', enabled: true }) });
    await typer.start(); await flush();
    const pendingUpdate = typer.onUpdate(upd('before stop'));
    const stopped = typer.stop();
    await Promise.all([pendingUpdate, stopped]);
    await typer.onUpdate(upd('before stop and a late decode')); await flush();
    await clock.advance(1000);
    assert.ok(!inj.buf().includes('late decode'));
    assert.strictEqual(clock.timers.length, 0, 'no timer left running');
  });

  test('stop flushes the pending clipboard restore NOW', async () => {
    const { inj, typer } = rig();
    let flushed = 0;
    inj.restoreClipboardNow = () => { flushed++; };
    await typer.start(); await flush();
    await typer.stop();
    assert.strictEqual(flushed, 1);
  });

  test('watchdog: a hung injector call cannot keep the stop open past 400 ms; the reset is forced and logged', async () => {
    const { clock, inj, typer, logs } = rig();
    await typer.start(); await flush();
    assert.ok(inj.buf().length === 4, 'a marker is on screen, so the stop has an erase to do');
    inj.backspace = () => new Promise(() => {}); // never answers
    const p = typer.stop();
    let settled = null;
    p.then((r) => { settled = r; });
    await clock.advance(380);
    assert.strictEqual(settled, null, 'still waiting before 400 ms');
    await clock.advance(40);
    assert.deepStrictEqual(settled, { forced: true });
    assert.strictEqual(typer.state(), 'idle');
    assert.ok(logs.some((l) => /stop watchdog fired after 400 ms; forced reset/.test(l)));
    assert.strictEqual(typer._markerDrawn(), 0);
  });
});

describe('live typer: failures end the whole session (onFailed)', () => {
  test('modifier timeout, elevated at start and an injector error each report once; a stop and a disabled setting do not', async () => {
    let r = rig(); r.inj.waitFails = true; await r.typer.start(); await flush();
    assert.deepStrictEqual(r.failed, ['modifier-timeout']);
    r = rig(); r.inj.setForeground({ elevated: true }); await r.typer.start(); await flush();
    assert.deepStrictEqual(r.failed, ['elevated']);
    r = rig({ settings: () => ({ markerMode: 'off', enabled: true }) });
    await r.typer.start(); await flush();
    r.inj.typeText = async () => ({ ok: false, code: 'blocked', error: 'blocked', sent: 0 });
    await r.typer.onUpdate(upd('words')); await flush();
    assert.deepStrictEqual(r.failed, ['blocked']);
    r = rig(); await r.typer.start(); await flush(); await r.typer.stop();
    assert.deepStrictEqual(r.failed, []);
    r = rig({ settings: () => ({ markerMode: 'off', enabled: false }) }); await r.typer.start();
    assert.deepStrictEqual(r.failed, []);
  });

  test('onState reports every change (the tray tooltip follows it)', async () => {
    const { typer, states } = rig();
    await typer.start(); await flush(); await typer.stop();
    assert.deepStrictEqual(states, ['starting', 'listening', 'idle']);
  });
});

describe('live typer: diagnostics and the report-backed fixes', () => {
  test('abort log carries the offending VK list (abortOnInput on)', async () => {
    const { clock, inj, typer, logs } = rig({ abortOnInput: true });
    await typer.start(); await flush();
    inj.pressKeys([0x41, 0x42]);
    await clock.advance(100);
    assert.ok(logs.some((l) => /aborted \(key 0x41,0x42\)/.test(l)), logs.join('|'));
  });

  test('start logs foreground class, process, elevation and the resolved marker mode', async () => {
    const { inj, typer, logs } = rig();
    inj.setForeground({ className: 'CASCADIA_HOSTING_WINDOW_CLASS', processName: 'windowsterminal.exe' });
    await typer.start(); await flush();
    const l = logs.find((x) => /^Live typing: start /.test(x));
    assert.ok(l, logs.join('|'));
    assert.match(l, /class=CASCADIA_HOSTING_WINDOW_CLASS/);
    assert.match(l, /process=windowsterminal\.exe/);
    assert.match(l, /elevated=false/);
    assert.match(l, /marker=off markerPolicy=none/); // default: no marker anywhere, not even in a class that animates
    assert.match(l, /injectMode=paste/); // Windows Terminal: paste by class
  });

  test('every state transition is logged with a reason', async () => {
    const { clock, inj, typer, logs } = rig({ abortOnInput: true });
    await typer.start(); await flush();
    inj.pressKeys([0x41]);
    await clock.advance(100);
    for (const re of [/state idle -> starting \(/, /state starting -> listening \(/, /state listening -> paused \(key/]) {
      assert.ok(logs.some((l) => re.test(l)), `${re}: ${logs.join('|')}`);
    }
  });

  test('VK_PACKET (0xE7) and VK_PROCESSKEY (0xE5) never count as a real key (abortOnInput on; report row 2: unproven that our own packets are invisible to GetAsyncKeyState)', async () => {
    const { clock, inj, typer } = rig({ abortOnInput: true });
    await typer.start(); await flush();
    inj.pressKeys([0xE7, 0xE5]);
    await clock.advance(300);
    assert.strictEqual(typer.state(), 'listening');
    inj.pressKeys([0x41]);
    await clock.advance(100);
    assert.strictEqual(typer.state(), 'paused', 'an ordinary key still aborts');
  });

  test('start(snapshot) uses the foreground taken in the hotkey callback, not a late read', async () => {
    const { inj, typer, logs } = rig({ settings: () => ({ markerMode: 'auto', enabled: true }) });
    // the live foreground says Notepad; the snapshot says legacy console: the marker mode must follow the snapshot
    await typer.start({ hwnd: 'A', pid: 1, processName: 'cmd.exe', className: 'ConsoleWindowClass', elevated: false });
    await flush();
    assert.ok(!BRAILLE_RE.test(inj.buf()));
    assert.ok(logs.some((l) => /start .*snapshot=hotkey/.test(l)));
  });

  test('abort("hotkey") while still starting (modifier wait pending) is ignored; the session then starts', async () => {
    const { inj, typer, logs } = rig();
    let release;
    inj.waitModifiersReleased = () => new Promise((r) => { release = () => r({ ok: true, waitedMs: 5 }); });
    const started = typer.start();
    await flush();
    assert.strictEqual(typer.state(), 'starting');
    await typer.abort('hotkey');
    assert.strictEqual(typer.state(), 'starting', 'a held-key repeat must not end a starting session');
    assert.ok(logs.some((l) => /ignored hotkey while starting/.test(l)));
    assert.deepStrictEqual(await typer.start(), { ok: true, already: true });
    release();
    const r = await started;
    assert.strictEqual(r.ok, true);
    assert.strictEqual(typer.state(), 'listening');
    assert.match(inj.buf(), /^[\u2800-\u28FF]{4}$/);
  });

  test('other aborts still end a starting session', async () => {
    const { inj, typer } = rig();
    let release;
    inj.waitModifiersReleased = () => new Promise((r) => { release = () => r({ ok: true, waitedMs: 1 }); });
    const started = typer.start();
    await flush();
    const aborted = typer.abort('error');
    assert.strictEqual(typer.state(), 'paused');
    release();
    await aborted;
    assert.deepStrictEqual(await started, { ok: false, code: 'aborted' });
    assert.strictEqual(inj.stream.length, 0);
  });

  test('blocked typing with an unreadable process token says "probably running as administrator"', async () => {
    const { inj, typer, notes, logs } = rig();
    inj.setForeground({ elevated: null, probablyElevated: true, tokenError: 5 });
    inj.typeText = async () => ({ ok: false, code: 'blocked', error: 'blocked', sent: 0, probablyElevated: true });
    await typer.start(); await flush();
    assert.ok(notes.some((n) => /probably running as administrator/.test(n)), notes.join('|'));
    assert.ok(logs.some((l) => /probably elevated/.test(l)));
  });

  test('clipboard-only fallback after a blocked send also names the likely cause', async () => {
    const { inj, typer, notes } = rig();
    inj.typeText = async () => ({ ok: true, method: 'clipboard', typed: false, sent: 0, fellBackFrom: 'unicode', probablyElevated: true });
    await typer.start(); await flush();
    await typer.onUpdate(upd('hi')); await flush();
    assert.ok(notes.some((n) => /clipboard/.test(n) && /administrator/.test(n)), notes.join('|'));
  });
});
