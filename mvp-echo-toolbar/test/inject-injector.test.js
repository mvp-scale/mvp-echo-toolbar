const { test, describe } = require('node:test');
const assert = require('node:assert');
const { fakeInjector } = require('../app/main/inject/fake');
const { VK } = require('../app/main/inject/contract');
const { createPlatform } = require('../app/main/inject/platform');

describe('injector stream', () => {
  for (const [name, text] of [['ascii', 'hello world'], ['accented', 'caf\u00e9 \u00f1 na\u00efve'], ['emoji', 'ok \u{1F600} done'], ['500 chars', 'abcdefghij'.repeat(50)]]) {
    test(`types ${name}`, async () => {
      const f = fakeInjector();
      const r = await f.typeText(text);
      assert.deepStrictEqual([r.ok, r.method], [true, 'unicode']);
      assert.strictEqual(f.buffer(), text);
    });
  }
  test('backspace removes exactly n', async () => {
    const f = fakeInjector();
    await f.typeText('abcdef');
    assert.strictEqual((await f.backspace(4)).ok, true);
    assert.strictEqual(f.buffer(), 'ab');
  });
});

describe('modifiers', () => {
  test('waits until released', async () => {
    const f = fakeInjector();
    f.pressKeys([VK.LCONTROL, VK.LMENU]);
    f.releaseAfter(3);
    const r = await f.waitModifiersReleased({ timeoutMs: 1000 });
    assert.strictEqual(r.ok, true);
    assert.ok(r.waitedMs > 0);
  });
  test('times out and does not inject', async () => {
    const f = fakeInjector();
    f.pressKeys([VK.LMENU]);
    const r = await f.waitModifiersReleased({ timeoutMs: 100 });
    assert.deepStrictEqual([r.ok, r.code], [false, 'modifier-timeout']);
    assert.strictEqual(f.stream.length, 0);
  });
  for (const vk of [VK.SHIFT, VK.CONTROL, VK.MENU, VK.LWIN, VK.RCONTROL]) {
    test(`never types or backspaces while 0x${vk.toString(16)} is down`, async () => {
      const f = fakeInjector({ options: { mode: 'paste' } });
      f.pressKeys([vk]);
      assert.strictEqual((await f.typeText('x')).code, 'modifier-held');
      assert.strictEqual((await f.backspace(2)).code, 'modifier-held');
      assert.strictEqual(f.stream.length, 0);
    });
  }
  test('a non-modifier key does not block', async () => {
    const f = fakeInjector();
    f.pressKeys([0x41]);
    assert.strictEqual((await f.typeText('x')).ok, true);
  });
});

describe('fallback', () => {
  test('unicode blocked -> paste, reported honestly', async () => {
    const f = fakeInjector();
    f.failNext('blocked');
    const r = await f.typeText('hi');
    assert.deepStrictEqual([r.ok, r.method, r.fellBackFrom], [true, 'paste', 'unicode']);
    assert.deepStrictEqual(f.stream, [{ op: 'paste', text: 'hi' }]);
  });
  test('paste blocked too -> text left on clipboard, typed:false', async () => {
    const f = fakeInjector({ options: { mode: 'paste' } });
    f.failNext('blocked-paste');
    const r = await f.typeText('hi');
    assert.deepStrictEqual([r.ok, r.method, r.typed], [true, 'clipboard', false]);
    assert.strictEqual(f.clipboardText(), 'hi');
  });
  test('clipboard unusable after block -> error code, not silent', async () => {
    const f = fakeInjector();
    f.failNext('blocked');
    f.platform.sendUnicode = () => ({ sent: 0, expected: 4 });
    f.failNext('clipboard');
    const r = await f.typeText('hi');
    assert.deepStrictEqual([r.ok, r.code], [false, 'blocked']);
  });
  test('partial send is not retried (no duplicate text)', async () => {
    const f = fakeInjector();
    f.platform.sendUnicode = () => ({ sent: 2, expected: 4 });
    const r = await f.typeText('hi');
    assert.deepStrictEqual([r.ok, r.code], [false, 'partial']);
    assert.strictEqual(f.stream.length, 0);
  });
  test('platform throw -> unsupported', async () => {
    const f = fakeInjector();
    f.failNext('throw');
    assert.strictEqual((await f.typeText('x')).code, 'unsupported');
  });
  test('clipboard mode types nothing', async () => {
    const f = fakeInjector({ options: { mode: 'clipboard' } });
    const r = await f.typeText('abc');
    assert.strictEqual(r.typed, false);
    assert.strictEqual(f.stream.length, 0);
  });
});

test('elevation notice once', () => {
  const f = fakeInjector();
  assert.strictEqual(f.elevationNotice({ elevated: false }), false);
  assert.strictEqual(f.elevationNotice({ elevated: null }), false);
  assert.strictEqual(f.elevationNotice({ elevated: true }), true);
  assert.strictEqual(f.elevationNotice({ elevated: true }), false);
});

test('linux and darwin stubs throw clearly', () => {
  for (const p of ['linux', 'darwin']) {
    const pl = createPlatform({ platform: p });
    for (const m of ['sendUnicode', 'sendBackspace', 'sendCtrlV', 'sendKeyUp', 'keysDown', 'foreground']) {
      assert.throws(() => pl[m]('x'), new RegExp(`not supported on ${p} yet`));
    }
  }
});

describe('success logging (lengths and classes only, never text)', () => {
  test('unicode, backspace and paste sends log counts, foreground class and process', async () => {
    const logs = [];
    const f = fakeInjector({ log: (s) => logs.push(s) });
    await f.typeText('secret words');
    await f.backspace(4);
    const p = fakeInjector({ options: { mode: 'paste' }, log: (s) => logs.push(s) });
    await p.typeText('more secret');
    assert.ok(logs.some((l) => /^inject: unicode sent 24\/24 .*class=Notepad.*process=notepad\.exe/.test(l)), logs.join('|'));
    assert.ok(logs.some((l) => /^inject: backspace sent 8\/8 /.test(l)));
    assert.ok(logs.some((l) => /^inject: paste sent 4\/4 /.test(l)));
    assert.ok(!logs.some((l) => /secret|words|more/.test(l)), 'no dictated text in logs');
  });
  test('a long session does not flood the log: first sends logged, then sampled', async () => {
    const logs = [];
    const f = fakeInjector({ log: (s) => logs.push(s) });
    for (let i = 0; i < 300; i++) await f.typeText('ab');
    const n = logs.filter((l) => /^inject: unicode sent/.test(l)).length;
    assert.ok(n >= 20 && n < 100, `logged ${n} of 300`);
  });
  test('blocked send (0 accepted) logs the likely cause and is marked probablyElevated', async () => {
    const logs = [];
    const f = fakeInjector({ log: (s) => logs.push(s) });
    f.failNext('blocked');
    const r = await f.typeText('hi');
    assert.strictEqual(r.probablyElevated, true);
    assert.ok(logs.some((l) => /accepted 0 events.*probably elevated/.test(l)));
  });
});

describe('paste sessions (clipboard paste by class)', () => {
  const { resolveInjectMode } = require('../app/main/inject/injector');
  const sess = (f, mode = 'paste') => f.beginSession({ mode });

  test('resolveInjectMode: setting wins; auto pastes only where the class policy is none', () => {
    assert.strictEqual(resolveInjectMode('auto', 'none'), 'paste');
    assert.strictEqual(resolveInjectMode('auto', 'animate'), 'type');
    assert.strictEqual(resolveInjectMode(undefined, 'static'), 'type');
    assert.strictEqual(resolveInjectMode('type', 'none'), 'type');
    assert.strictEqual(resolveInjectMode('paste', 'animate'), 'paste');
  });
  test('chunk: snapshot taken once, write verified, Ctrl+V sent, clipboard restored 4 s after the LAST chunk', async () => {
    const logs = [];
    const f = fakeInjector({ clipboardText: 'user text', log: (l) => logs.push(l) });
    sess(f);
    for (const t of ['hello', ' there']) {
      const r = await f.typeText(t);
      assert.deepStrictEqual([r.ok, r.method], [true, 'paste']);
    }
    assert.deepStrictEqual(f.stream.map((s) => [s.op, s.text]), [['paste', 'hello'], ['paste', ' there']]);
    assert.strictEqual(logs.filter((l) => /snapshot taken/.test(l)).length, 1);
    assert.strictEqual(f.clipboardText(), ' there');
    f.advanceTimers(3900);
    assert.strictEqual(f.clipboardText(), ' there', 'not restored before 4 s');
    f.advanceTimers(200);
    assert.strictEqual(f.clipboardText(), 'user text');
    assert.ok(logs.some((l) => /clipboard restored \(9 chars\)/.test(l)));
    assert.ok(!logs.some((l) => /hello|there|user text/.test(l)), 'lengths only');
  });
  test('another chunk inside the 4 s restarts the timer and keeps the ORIGINAL snapshot', async () => {
    const f = fakeInjector({ clipboardText: 'mine' });
    sess(f);
    await f.typeText('one');
    f.advanceTimers(3000);
    sess(f); // a new live session while the restore is pending must not snapshot our own chunk
    await f.typeText('two');
    f.advanceTimers(3000);
    assert.strictEqual(f.clipboardText(), 'two');
    f.advanceTimers(1500);
    assert.strictEqual(f.clipboardText(), 'mine');
  });
  test('not restored when something else wrote the clipboard meanwhile (sequence number changed)', async () => {
    const logs = [];
    const f = fakeInjector({ clipboardText: 'mine', log: (l) => logs.push(l) });
    sess(f);
    await f.typeText('chunk');
    f.touchClipboard('copied by the user in the meantime');
    f.advanceTimers(4100);
    assert.strictEqual(f.clipboardText(), 'copied by the user in the meantime');
    assert.ok(logs.some((l) => /changed by something else/.test(l)));
  });
  test('restoreClipboardNow (app quit) restores at once, only if unchanged', async () => {
    const f = fakeInjector({ clipboardText: 'mine' });
    sess(f);
    await f.typeText('chunk');
    f.restoreClipboardNow();
    assert.strictEqual(f.clipboardText(), 'mine');
    assert.strictEqual(f.pendingTimers(), 0);
  });
  test('marker characters are never put on the clipboard, even in a paste session', async () => {
    const f = fakeInjector({ clipboardText: 'mine' });
    sess(f);
    const r = await f.typeText('.:!|', { marker: true });
    assert.deepStrictEqual([r.ok, r.method], [true, 'unicode']);
    assert.strictEqual(f.clipboardText(), 'mine');
    assert.deepStrictEqual(f.stream, [{ op: 'text', text: '.:!|' }]);
  });
  test('a blocked Ctrl+V leaves the text on the clipboard, says so, and does not restore over it', async () => {
    const f = fakeInjector({ clipboardText: 'mine' });
    sess(f);
    f.failNext('blocked-paste');
    const r = await f.typeText('abc');
    assert.deepStrictEqual([r.ok, r.typed, r.method], [true, false, 'clipboard']);
    f.advanceTimers(10000);
    assert.strictEqual(f.clipboardText(), 'abc');
  });
  test('clipboard write that does not stick fails honestly and sends no keys', async () => {
    const f = fakeInjector({ clipboardText: 'mine' });
    sess(f);
    f.failNext('clipboard');
    const r = await f.typeText('abc');
    assert.deepStrictEqual([r.ok, r.code], [false, 'clipboard-failed']);
    assert.strictEqual(f.stream.length, 0);
  });
  test('a held modifier blocks the paste too', async () => {
    const f = fakeInjector({ clipboardText: 'mine' });
    sess(f);
    f.pressKeys([VK.LCONTROL]);
    assert.strictEqual((await f.typeText('x')).code, 'modifier-held');
    assert.strictEqual(f.stream.length, 0);
  });
  test('session mode type (or no session): normal typing, clipboard untouched', async () => {
    const f = fakeInjector({ clipboardText: 'mine' });
    sess(f, 'type');
    await f.typeText('abc');
    assert.strictEqual(f.clipboardText(), 'mine');
    assert.deepStrictEqual(f.stream, [{ op: 'text', text: 'abc' }]);
  });
  test('endSession returns to typing; a pending restore still fires', async () => {
    const f = fakeInjector({ clipboardText: 'mine' });
    sess(f);
    await f.typeText('abc');
    f.endSession();
    await f.typeText('def');
    assert.strictEqual(f.stream[f.stream.length - 1].op, 'text');
    f.advanceTimers(4100);
  });
});

describe('short sends and pacing', () => {
  test('a short unicode send reports sent AND expected', async () => {
    const f = fakeInjector();
    f.failNext('short');
    const r = await f.typeText('abcdef');
    assert.deepStrictEqual([r.ok, r.code, r.sent, r.expected], [false, 'partial', 6, 12]);
    const ok = await f.typeText('xy');
    assert.deepStrictEqual([ok.ok, ok.sent, ok.expected], [true, 4, 4]);
  });
  test('paced send: one unit per platform call, 1 ms apart, same text in the end', async () => {
    const f = fakeInjector();
    const units = [];
    const orig = f.platform.sendUnicode;
    f.platform.sendUnicode = (t) => { units.push(t.length); return orig(t); };
    const t0 = f.platform; // keep lint quiet
    const r = await f.typeText('hello', { paced: true });
    assert.ok(t0);
    assert.deepStrictEqual([r.ok, r.sent, r.expected], [true, 10, 10]);
    assert.deepStrictEqual(units, [1, 1, 1, 1, 1]);
    assert.strictEqual(f.buffer(), 'hello');
  });
  test('paced send that stalls partway reports partial with the units accepted', async () => {
    const f = fakeInjector();
    let n = 0;
    const orig = f.platform.sendUnicode;
    f.platform.sendUnicode = (t) => (++n === 3 ? { sent: 0, expected: 2 } : orig(t));
    const r = await f.typeText('hello', { paced: true });
    assert.deepStrictEqual([r.ok, r.code, r.sent, r.expected], [false, 'partial', 4, 6]);
  });
});

describe('3.2.7: stop-safe injector', () => {
  test('waitModifiersReleased({isCancelled}) returns at once with code "cancelled", never injecting', async () => {
    const f = fakeInjector();
    f.pressKeys([VK.LMENU]);
    let cancel = false;
    const p = f.waitModifiersReleased({ timeoutMs: 3000, isCancelled: () => cancel });
    cancel = true;
    const r = await p;
    assert.deepStrictEqual([r.ok, r.code], [false, 'cancelled']);
    assert.strictEqual(f.stream.length, 0);
  });

  test('a restore asked for while a paste is settling waits for the settle, then runs (the target never reads the restored text)', async () => {
    const { createInjector } = require('../app/main/inject/injector');
    let clip = 'user text';
    let seq = 1;
    const sent = [];
    let releaseSettle;
    const platform = {
      foreground: () => ({ className: 'X', processName: 'x.exe' }),
      keysDown: () => [],
      sendCtrlV: () => { sent.push(clip); return { sent: 4, expected: 4 }; },
      clipboardSequence: () => seq,
    };
    const clipboard = { writeText(s) { clip = s; seq++; }, readText: () => clip };
    const inj = createInjector({
      platform, clipboard, log: () => {},
      sleep: () => new Promise((r) => { releaseSettle = r; }),
      setTimer: () => 1, clearTimer: () => {},
    });
    inj.beginSession({ mode: 'paste' });
    const typing = inj.typeText('chunk');
    await new Promise((r) => setImmediate(r));
    assert.deepStrictEqual(sent, ['chunk'], 'Ctrl+V went out with our text on the clipboard');
    const early = inj.restoreClipboardNow();
    assert.strictEqual(early.reason, 'deferred');
    assert.strictEqual(clip, 'chunk', 'clipboard untouched while the paste is settling');
    releaseSettle();
    await typing;
    assert.strictEqual(clip, 'user text', 'restored right after the settle');
  });
});
