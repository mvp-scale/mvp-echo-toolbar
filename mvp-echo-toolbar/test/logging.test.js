/**
 * 3.2.9 logging: no file unless `logging: true`; the console gets start-up, one
 * line per dictation, state changes and errors; a bounded memory ring keeps the
 * detail for "Save log". And the settings file is not re-read on every use.
 */
const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mvp-logging-'));
for (const k of ['TMPDIR', 'TEMP', 'TMP']) process.env[k] = root;

const logger = require('../app/main/logger.js');
const { createConfigReader } = require('../app/stt/config-store.js');

console.log = () => {};
const logFile = logger.getLogPath();
const settle = () => new Promise((r) => setTimeout(r, 30));
const echoed = [];
logger.setConsoleSink((line) => echoed.push(line));
const last = () => logger.getLines().at(-1);

describe('log file is opt-in', () => {
  test('nothing is written by default, not even at start-up or shutdown', async () => {
    logger.clearLog();
    logger.log('detail before the setting is known');
    logger.log.event('MVP-Echo Toolbar: Starting');
    logger.flushSync();
    await settle();
    assert.strictEqual(logger.isFileLogging(), false);
    assert.strictEqual(fs.existsSync(logFile), false);
    logger.setFileLogging(false);
    assert.strictEqual(fs.existsSync(logFile), false);
  });

  test('logging: true writes the lines kept so far, then every later one', async () => {
    logger.setFileLogging(true);
    logger.log('a later detail line');
    logger.flushSync();
    await settle();
    const text = fs.readFileSync(logFile, 'utf8');
    assert.match(text, /detail before the setting is known/);
    assert.match(text, /a later detail line/);
    assert.strictEqual(text.match(/a later detail line/g).length, 1);
    logger.setFileLogging(false);
  });
});

describe('levels', () => {
  const kind = (line, from = logger.log) => { from(line); return last().level; };

  test('console lines: events and errors only', () => {
    echoed.length = 0;
    assert.strictEqual(kind('PersistentHost: ok model=x time=12ms chars=3'), 'detail');
    assert.strictEqual(kind('State: ready · GPU', logger.log.event), 'event');
    assert.strictEqual(kind('RemoteAdapter: transcription failed: boom'), 'error');
    assert.strictEqual(kind('UNCAUGHT EXCEPTION: x'), 'error');
    assert.strictEqual(kind('Capture window lost (crash) - recreating it'), 'error');
    assert.strictEqual(echoed.length, 4);
  });

  test('renderer lines are classed by what they are, and never sent back to the console they came from', () => {
    echoed.length = 0;
    const from = logger.log.fromRenderer;
    assert.strictEqual(kind('[capture] ✓ 12 chars · rec 1.2s · proc 0.3s · copied', from), 'event');
    assert.strictEqual(kind('[capture] ∅ no speech · rec 1.0s', from), 'event');
    assert.strictEqual(kind('[capture] live: 9 chars · 2 chunks · 0 failed · copied · rec 2.0s', from), 'event');
    assert.strictEqual(kind('[capture] [timing] stop ms=3', from), 'detail');
    assert.strictEqual(kind('[capture] ERROR: CaptureApp: boom', from), 'error');
    assert.strictEqual(kind('[capture] WARN: CaptureApp: failed to load config', from), 'detail');
    assert.deepStrictEqual(echoed, []);
  });

  test('a harmless engine warning is not logged as an error', () => {
    echoed.length = 0;
    const warning = '2026-12-19 10:00:00 [W:onnxruntime:, session_state.cc:1280 VerifyEachNodeIsAssignedToAnEp] Some nodes were not assigned';
    for (const line of [`[capture] ERROR: \u001b[0;93m${warning}\u001b[m`, `[console:capture:error] ${warning} (blob:1)`]) {
      logger.log.fromRenderer(line);
      assert.strictEqual(last().level, 'detail');
      assert.doesNotMatch(last().line, /ERROR:|:error\]/);
    }
    logger.log.fromRenderer('[capture] ERROR: [E:onnxruntime:, x] out of memory');
    assert.strictEqual(last().level, 'error');
  });

  test('the console replay holds only event and error lines', () => {
    assert.ok(logger.consoleLines().length > 0);
    assert.ok(logger.consoleLines().every((l) => !l.includes('[timing]')));
  });
});

describe('memory ring and Save log', () => {
  test('keeps the last 500 lines, each bounded', () => {
    for (let i = 0; i < 700; i++) logger.log(`line ${i}`);
    logger.log('x'.repeat(10000));
    const lines = logger.getLines().filter((r) => r.level === 'detail');
    assert.strictEqual(lines.length, 500);
    assert.ok(lines.at(-1).line.length < 2100);
    assert.ok(lines[0].line.endsWith('line 201'));
  });

  test('saveLog writes them to the folder asked for, only when asked', () => {
    const file = logger.saveLog(root, new Date('2026-12-19T10:11:12Z'));
    assert.match(path.basename(file), /^mvp-echo-toolbar-log-20261219-101112\.txt$/);
    assert.match(fs.readFileSync(file, 'utf8'), /line 699/);
  });

  test('per-decode detail lines do not push errors and events out', () => {
    logger.log('PersistentHost: call failed: addon process exited');
    logger.log.event('State: after the crash');
    for (let i = 0; i < 2000; i++) logger.log(`PersistentHost: ok time=${i}ms`);
    const text = logger.getLines().map((r) => r.line).join('\n');
    assert.ok(text.includes('addon process exited'), 'the error is still there');
    assert.ok(text.indexOf('addon process exited') < text.indexOf('State: after the crash'), 'oldest first');
    assert.ok(logger.getLines().length <= 1000);
  });
});

describe('settings file is read once until it changes', () => {
  test('repeat reads do not touch the file; an edit is picked up', () => {
    const file = path.join(root, 'app-config.json');
    fs.writeFileSync(file, JSON.stringify({ logging: false }));
    const read = createConfigReader(file, 'app-config.json');
    const real = fs.readFileSync;
    let reads = 0;
    fs.readFileSync = (p, ...a) => { if (p === file) reads++; return real(p, ...a); };
    try {
      const first = read();
      const again = [read(), read()];
      assert.strictEqual(reads, 1);
      assert.strictEqual(first.fresh, true);
      assert.ok(again.every((r) => r.fresh === false && r.value.logging === false));
      again[0].value.logging = 'mutated by a caller';
      assert.strictEqual(read().value.logging, false);
      fs.writeFileSync(file, JSON.stringify({ logging: true }));
      const next = read();
      assert.strictEqual(next.value.logging, true);
      assert.strictEqual(next.fresh, true);
    } finally {
      fs.readFileSync = real;
    }
  });

  test('a missing file is asked again, not remembered', () => {
    const file = path.join(root, 'later.json');
    const read = createConfigReader(file, 'later.json');
    assert.strictEqual(read().source, 'missing');
    fs.writeFileSync(file, '{"a":1}');
    assert.strictEqual(read().value.a, 1);
  });
});
