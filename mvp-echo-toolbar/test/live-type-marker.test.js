const { test, describe } = require('node:test');
const assert = require('node:assert');
const m = require('../app/main/live-type/marker');

describe('marker frames', () => {
  test('braille: 4-char sliding window over the 15-step pattern, exact sequence', () => {
    const P = '\u2840\u2844\u2846\u2847\u28C7\u28E7\u28F7\u28FF\u28F7\u28E7\u28C7\u2847\u2846\u2844\u2840';
    assert.strictEqual(m.BRAILLE_PATTERN, P);
    assert.strictEqual(m.brailleFrame(0), '\u2840\u2844\u2846\u2847');
    assert.strictEqual(m.brailleFrame(1), '\u2844\u2846\u2847\u28C7');
    assert.strictEqual(m.brailleFrame(4), '\u28C7\u28E7\u28F7\u28FF');
    assert.strictEqual(m.brailleFrame(12), '\u2846\u2844\u2840\u2840'); // wraps
    for (let i = 0; i < 60; i++) assert.strictEqual([...m.brailleFrame(i)].length, 4);
    assert.strictEqual(m.brailleFrame(15), m.brailleFrame(0));
  });
  test('ascii: 4-char level meter over " .:!|"', () => {
    assert.strictEqual(m.asciiFrame(0), '    ');
    assert.strictEqual(m.asciiFrame(1), '||||');
    assert.strictEqual(m.asciiFrame(0.5), '||  ');
    for (let l = 0; l <= 1; l += 0.05) {
      const f = m.asciiFrame(l);
      assert.strictEqual(f.length, 4);
      for (const c of f) assert.ok(' .:!|'.includes(c));
    }
    assert.strictEqual(m.asciiFrame(NaN), '    ');
  });
  test('frame() picks the style; ascii without a level pulses and stays 4 chars', () => {
    assert.strictEqual(m.frame('braille', 2), m.brailleFrame(2));
    for (let i = 0; i < 30; i++) assert.strictEqual(m.frame('ascii', i).length, 4);
    assert.strictEqual(m.frame('ascii', 3, 1), '||||');
  });
  test('mode resolution: off is the default and the legacy "auto"; braille and ascii are explicit; the window no longer matters', () => {
    assert.strictEqual(m.resolveMarkerMode(undefined), 'off');
    assert.strictEqual(m.resolveMarkerMode('off', { className: 'Notepad' }), 'off');
    assert.strictEqual(m.resolveMarkerMode('auto', { className: 'ConsoleWindowClass' }), 'off');
    assert.strictEqual(m.resolveMarkerMode('auto', { className: 'CASCADIA_HOSTING_WINDOW_CLASS' }), 'off');
    assert.strictEqual(m.resolveMarkerMode('braille', { className: 'ConsoleWindowClass' }), 'braille');
    assert.strictEqual(m.resolveMarkerMode('ascii', { className: 'Notepad' }), 'ascii');
    assert.strictEqual(m.FRAME_INTERVAL_MS, 500);
    assert.strictEqual(m.ANIMATE_MIN_INTERVAL_MS, 500);
    assert.strictEqual(m.MAX_BACKSPACES_PER_REDRAW, 4);
  });
  const CLASSES = [
    { className: 'CASCADIA_HOSTING_WINDOW_CLASS', processName: 'windowsterminal.exe' },
    { className: 'Notepad', focusClassName: 'RichEditD2DPT', processName: 'notepad.exe' },
    { className: 'ConsoleWindowClass', processName: 'conhost.exe' },
    { className: 'Chrome_WidgetWin_1', focusClassName: 'Chrome_RenderWidgetHostHWND', processName: 'chrome.exe' },
    { className: 'SomethingElse', processName: 'x.exe' },
    null, {},
  ];
  test('markerPolicy: the DEFAULT (marker off) is "none" for every class, even ones that could animate', () => {
    for (const fg of CLASSES) assert.strictEqual(m.markerPolicy(fg), 'none', JSON.stringify(fg));
    for (const fg of CLASSES) assert.strictEqual(m.markerPolicy(fg, { markerMode: 'off' }), 'none');
    assert.strictEqual(m.markerPolicy(CLASSES[2], { markerMode: 'auto' }), 'none'); // legacy value = off
  });
  test('markerPolicy table (marker switched on): WT, Notepad, RichEdit family = none; console, Chrome, others = animate', () => {
    const on = { markerMode: 'ascii' };
    assert.strictEqual(m.markerPolicy(CLASSES[0], on), 'none');
    assert.strictEqual(m.markerPolicy(CLASSES[1], on), 'none');
    assert.strictEqual(m.markerPolicy({ className: 'Whatever', focusClassName: 'RICHEDIT50W', processName: 'wordpad.exe' }, on), 'none');
    assert.strictEqual(m.markerPolicy({ className: 'X', focusClassName: 'RichEdit20W' }, on), 'none');
    assert.strictEqual(m.markerPolicy({ className: 'Edit', processName: 'notepad.exe' }, on), 'none'); // classic Notepad: process rule
    assert.strictEqual(m.markerPolicy({ className: 'Whatever', focusClassName: 'RichEditD2DPT' }, on), 'none'); // focus class alone decides
    assert.strictEqual(m.markerPolicy(CLASSES[2], on), 'animate');
    assert.strictEqual(m.markerPolicy(CLASSES[3], on), 'animate');
    assert.strictEqual(m.markerPolicy(CLASSES[4], { markerMode: 'braille' }), 'animate');
    assert.strictEqual(m.markerPolicy(null, on), 'animate');
  });
  test('markerPolicy overrides: focus class, then class, then process; keys are case-insensitive; invalid values are ignored; they can turn the marker on', () => {
    assert.strictEqual(m.markerPolicy(CLASSES[2], { overrides: { ConsoleWindowClass: 'animate' } }), 'animate'); // marker setting is off, override wins
    assert.strictEqual(m.markerPolicy(CLASSES[2], { overrides: { consolewindowclass: 'static' }, markerMode: 'ascii' }), 'static');
    assert.strictEqual(m.markerPolicy(CLASSES[1], { overrides: { RichEditD2DPT: 'animate' }, markerMode: 'ascii' }), 'animate');
    assert.strictEqual(m.markerPolicy(CLASSES[1], { overrides: { 'notepad.exe': 'animate', RichEditD2DPT: 'none' }, markerMode: 'ascii' }), 'none'); // focus class first
    assert.strictEqual(m.markerPolicy(CLASSES[3], { overrides: { Chrome_WidgetWin_1: 'none' }, markerMode: 'ascii' }), 'none');
    assert.strictEqual(m.markerPolicy(CLASSES[3], { overrides: { Chrome_WidgetWin_1: 'wiggle' }, markerMode: 'ascii' }), 'animate');
    assert.deepStrictEqual(m.POLICIES, ['animate', 'static', 'none']);
  });
});
