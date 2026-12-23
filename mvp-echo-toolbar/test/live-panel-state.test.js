/** live-panel-state.js and app-names.js: what the line says, beat by beat, for both keys. */
const { test, describe } = require('node:test');
const assert = require('node:assert');
const { createPanelState, wordCount, MAX_VIEW_CHARS } = require('../app/main/live-panel-state');
const { appName, isShell, isElevated } = require('../app/main/app-names');

const START = { active: true, committed: '', tentative: '', seq: 0 };
const partial = (committed, tentative = '', seq = 1) => ({ active: true, committed, tentative, seq });
const end = (committed = '') => ({ active: false, committed, tentative: '', seq: 9 });
const NOTES = { name: 'Notes', icon: null };
const on = (typed) => ({ active: true, paused: false, why: null, typed, target: NOTES, front: null, keyHeld: false });
const away = (typed, front = { name: 'Chrome', canType: true, elevated: false }, why = 'other-window') =>
  ({ active: true, paused: true, why, typed, target: NOTES, front, keyHeld: false });
function live() { const s = createPanelState(); s.update(START); s.micReady(1000); s.look(on(0)); return s; }
function record() { const s = createPanelState(); s.recordStarted(); s.micReady(1000); return s; }
const says = (s, now = 1000) => { const v = s.view(now); return [v.icon, v.message, v.fact]; };

describe('Ctrl+Alt+X, live', () => {
  test('Starting until it may be spoken to, Listening, then the words; the icon is the toolbar\'s', () => {
    const s = createPanelState();
    assert.strictEqual(s.update(START), 'started');
    assert.deepStrictEqual(says(s), ['recording', 'Starting\u2026', '']);
    s.micReady(1000); s.look(on(0));
    assert.deepStrictEqual(says(s), ['recording', 'Listening\u2026', '']);
    s.update(partial('So the first', 'thing')); s.look(on(12));
    const v = s.view();
    assert.deepStrictEqual([v.on, v.message, v.typed, v.rest, v.target.name], [true, '', 'So the first', 'thing', 'Notes']);
  });

  test('another window in front: paused at once, words counted, offered to that window; back again: recording', () => {
    const s = live();
    s.look(away(0));
    assert.deepStrictEqual(says(s), ['paused', 'Listening\u2026', 'Paused']);
    s.update(partial('one two three', 'four')); s.look(away(3));
    const v = s.view();
    assert.deepStrictEqual([v.icon, v.typed, v.rest, v.fact, v.front.name, v.target.name], ['paused', 'one', 'two three four', '2 waiting', 'Chrome', 'Notes']);
    s.look(on(13));
    assert.deepStrictEqual([s.view().icon, s.view().front, s.view().fact], ['recording', null, '']);
  });

  test('an administrator window is said in words and never offered; nor is one that cannot take text', () => {
    const s = live();
    s.look(away(0, { name: 'Terminal', canType: false, elevated: true }));
    assert.deepStrictEqual([s.view().fact, s.view().front], ['Terminal runs as administrator', null]);
    s.look(away(0, { name: 'File Explorer', canType: false, elevated: false }));
    assert.deepStrictEqual([s.view().icon, s.view().front], ['paused', null]);
  });

  test('no foreground for one look is not a pause; for two it is', () => {
    const s = live();
    s.look(away(0, null, 'unknown')); assert.strictEqual(s.view().icon, 'recording');
    s.look(away(0, null, 'unknown')); assert.strictEqual(s.view().icon, 'paused');
  });

  test('a held key is said; with typing switched off there is no target and all words count as done', () => {
    const s = live();
    s.look({ ...on(0), keyHeld: true }); assert.match(s.view().hint, /Key held/);
    const t = createPanelState(); t.update(START); t.look({ active: false }); t.update(partial('one two', 'three'));
    const v = t.view();
    assert.deepStrictEqual([v.icon, v.target, v.typed, v.rest, v.fact], ['recording', null, 'one two', 'three', '']);
  });

  test('stop keeps the words on the line, working then done; late partials do not bring it back', () => {
    const s = live(); s.update(partial('so far'));
    assert.ok(s.stopRequested()); assert.ok(!s.stopRequested());
    assert.deepStrictEqual([s.view().icon, s.view().typed + s.view().rest, s.view().on], ['processing', 'so far', false]);
    assert.strictEqual(s.update(end('so far so good')), 'ended'); s.finished({});
    assert.deepStrictEqual([s.view().icon, s.view().rest || s.view().typed, s.view().message], ['done', 'so far so good', '']);
    assert.strictEqual(s.update(partial('later', '', 5)), null);
    assert.ok(!s.needsAttention());
    const q = live(); q.update(partial('one')); q.look(on(3)); q.update(end('one two')); q.finished({});
    assert.deepStrictEqual([q.view().typed, q.view().rest], ['one two', ''], 'all of it is typed, so all of it looks typed');
  });

  test('leftover words: copied, or honestly not copied with a retry', () => {
    const s = live(); s.update(end('a b c'));
    s.finished({ count: 3, ok: false });
    assert.deepStrictEqual([s.view().icon, s.view().fact, s.view().retry], ['error', '3 words not copied', true]);
    s.finished({ count: 1, ok: true });
    assert.deepStrictEqual([s.view().icon, s.view().fact, s.view().retry, s.needsAttention()], ['done', '1 word copied', false, true]);
  });

  test('a blank end keeps the settled words; a new start wipes them; a refused start shows nothing by itself', () => {
    const s = live(); s.update(partial('kept words')); s.update(end('')); s.finished({});
    assert.strictEqual(s.view().typed + s.view().rest, 'kept words');
    s.update(START); assert.deepStrictEqual([s.view().typed, s.view().message], ['', 'Starting\u2026']);
    const r = createPanelState();
    assert.deepStrictEqual([r.update(end()), r.update(partial('x', '', 3)), r.phase()], [null, null, 'idle']);
  });

  test('its own toolbar signals do not disturb it; a problem is said, and gone when it is over', () => {
    const s = live(); s.update(partial('words'));
    s.signal('recording', 'Live transcribe: press the live hotkey again to stop', false, 0);
    assert.strictEqual(s.view().message, '');
    s.signal('error', 'Microphone is muted: unmute to talk', false, 0);
    assert.deepStrictEqual(says(s), ['error', 'Microphone is muted: unmute to talk', '']); assert.ok(s.view().on);
    s.signal('recording', undefined, false, 0); assert.strictEqual(s.view().message, '');
    s.stopRequested(); assert.strictEqual(s.signal('processing', undefined, false, 0), null);
    s.update(end('words')); s.finished({}); assert.strictEqual(s.signal('done', undefined, false, 0), null);
    assert.strictEqual(s.signal('error', 'Live: part of the speech was not transcribed. The rest is copied', false, 0), 'ended');
    assert.ok(s.trouble());
  });

  test('a model without live words says so before and after the start report', () => {
    const s = live(); s.signal('recording', 'No live preview for this model: the text comes when you stop', false, 0);
    assert.match(s.view().message, /^No live preview/); assert.strictEqual(s.view().icon, 'recording');
  });
});

describe('Ctrl+Alt+Z, record', () => {
  test('Starting, Listening with a clock, Transcribing with the clock stopped, then the words', () => {
    const s = createPanelState();
    assert.strictEqual(s.recordStarted(), 'started');
    assert.deepStrictEqual(says(s), ['recording', 'Starting\u2026', '']);
    s.micReady(1000);
    assert.deepStrictEqual(says(s, 8400), ['recording', 'Listening\u2026', '0:07']);
    assert.strictEqual(s.view(0).target, null);
    assert.strictEqual(s.signal('processing', undefined, false, 63000), 'changed');
    assert.deepStrictEqual(says(s, 99000), ['processing', 'Transcribing\u2026', '1:02']);
    s.recorded(' Send it today. '); assert.strictEqual(s.signal('done', undefined, false, 0), 'ended');
    assert.deepStrictEqual([s.view().icon, s.view().typed, s.view().message, s.view().fact], ['done', 'Send it today.', '', '']);
  });

  test('the words may come after "done"; a live report meanwhile is not mixed in', () => {
    const s = record(); s.signal('processing', undefined, false, 0); s.signal('done', undefined, false, 0);
    assert.strictEqual(s.update(partial('live words')), null);
    s.recorded('late'); assert.strictEqual(s.view().typed, 'late');
  });

  test('muted: said while the recording goes on; every other problem ends it', () => {
    const s = record();
    assert.strictEqual(s.signal('error', 'Microphone is muted: unmute to talk', false, 0), 'changed');
    assert.ok(s.view().on); assert.strictEqual(s.view().icon, 'error');
    s.signal('recording', undefined, false, 0); assert.deepStrictEqual(says(s), ['recording', 'Listening\u2026', '0:00']);
    assert.strictEqual(s.signal('error', 'Microphone disconnected: recording lost', false, 0), 'ended');
    assert.deepStrictEqual([s.view().on, s.view().message, s.trouble()], [false, 'Microphone disconnected: recording lost', true]);
  });

  test('a refused live press is said, then the recording has its line back', () => {
    const s = record(); s.signal('recording', 'Dictation is recording: stop it before starting live', false, 0);
    assert.match(s.view().message, /^Dictation is recording/); assert.ok(s.asideOver());
    assert.strictEqual(s.view().message, 'Listening\u2026');
    s.signal('error', 'Microphone is muted: unmute to talk', false, 0); assert.ok(!s.asideOver(), 'a problem that lasts stays');
  });

  test('silence and a dropped recording', () => {
    const s = record(); s.signal('processing', undefined, false, 0); s.signal('empty', undefined, false, 0);
    assert.strictEqual(s.view().message, 'No speech heard');
    const d = record(); assert.strictEqual(d.signal('ready', undefined, true, 0), 'ended'); assert.strictEqual(d.view().message, '');
  });

  test('a press that cannot start says why; ordinary toolbar changes never open the line', () => {
    const s = createPanelState();
    for (const [i, d, b] of [['ready', undefined, true], ['downloading', '40%', true], ['recording', undefined, false], ['done', undefined, false]]) {
      assert.strictEqual(s.signal(i, d, b, 0), null); assert.strictEqual(s.phase(), 'idle');
    }
    assert.strictEqual(s.signal('loading', 'Not recording: GPU model is still loading', false, 0), 'started');
    assert.deepStrictEqual(says(s), ['error', 'Not recording: GPU model is still loading', '']);
  });

  test('"Retry last recording" opens it at Transcribing', () => {
    const s = createPanelState();
    assert.strictEqual(s.signal('processing', undefined, false, 0), 'started');
    assert.deepStrictEqual(says(s), ['processing', 'Transcribing\u2026', '']);
  });
});

test('a long session sends only its end, cut at a word, with the typed border in place', () => {
  const s = live();
  const text = Array.from({ length: 2000 }, (_, i) => `w${i}`).join(' ');
  s.update(partial(text)); s.look(on(text.length - 5));
  const v = s.view();
  assert.ok(v.typed.length + v.rest.length <= MAX_VIEW_CHARS);
  assert.match(v.typed, /^w\d+ /);
  assert.strictEqual(v.rest, 'w1999');
});

test('the muted text it listens for is the one the capture page sends', async () => {
  const src = require('fs').readFileSync(require('path').join(__dirname, '../app/renderer/app/state-signal.ts'), 'utf8');
  assert.match(src, /detail: 'Microphone is muted: /); assert.match(src, /detail: 'No live preview /);
});

test('names and special windows', () => {
  assert.strictEqual(appName({ processName: 'msedge.exe' }), 'Edge');
  assert.strictEqual(appName({ processName: 'superwriter.exe' }), 'Superwriter');
  assert.strictEqual(appName(null), 'another window');
  assert.ok(isShell({ className: 'Shell_TrayWnd' })); assert.ok(!isShell({ className: 'CabinetWClass' }));
  assert.ok(isElevated({ elevated: null, probablyElevated: true })); assert.ok(!isElevated({ elevated: false }));
  assert.strictEqual(wordCount('  a  b '), 2);
});
