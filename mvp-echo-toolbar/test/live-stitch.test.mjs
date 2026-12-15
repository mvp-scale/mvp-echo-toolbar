/** WP8a — stitching overlapping live chunks into one transcript. */
import { test, describe } from 'node:test';
import assert from 'node:assert';
import {
  initialStitch, sameWord, mergeTimed, mergeText, markFailed, view, finalText,
} from '../app/renderer/app/live/stitch.ts';

const CFG = { holdbackS: 0.3, seamTolS: 0.25 };
const w = (text, s, e) => ({ text, start_time: s, end_time: e });
const spec = (seq, fromS, toS, final = false) => ({ seq, fromS, toS, commitFromS: fromS, final });
const say = (s) => finalText(s, 'timestamps');

describe('timestamps stitching', () => {
  test('a word inside the overlap is emitted once', () => {
    let s = mergeTimed(initialStitch(), spec(0, 0, 3), [w('the', 0.2, 0.4), w('quick', 0.5, 0.9), w('fox', 1.0, 1.4)], CFG);
    // the next chunk re-hears "quick fox" from the overlap
    s = mergeTimed(s, spec(1, 0, 6), [w('quick', 0.5, 0.9), w('fox', 1.0, 1.4), w('jumps', 3.2, 3.6)], CFG);
    assert.strictEqual(say(s), 'the quick fox jumps');
  });

  test('a word crossing the cut is held back, then committed from the next chunk', () => {
    let s = mergeTimed(initialStitch(), spec(0, 0, 3), [w('hello', 0.2, 0.6), w('wor', 2.8, 3.1)], CFG);
    assert.deepStrictEqual(view(s, 'timestamps'), { committed: 'hello', tentative: 'wor' });
    s = mergeTimed(s, spec(1, 2, 6), [w('world', 0.8, 1.3), w('again', 2.0, 2.4)], CFG);
    assert.deepStrictEqual(view(s, 'timestamps'), { committed: 'hello world again', tentative: '' });
  });

  test('+-0.12 s seam jitter on the same word gives one copy', () => {
    for (const jitter of [-0.12, 0.12]) {
      let s = mergeTimed(initialStitch(), spec(0, 0, 3), [w('alpha', 0.5, 1.0), w('beta', 1.5, 2.0)], CFG);
      s = mergeTimed(s, spec(1, 1, 5), [w('beta', 0.5 + jitter, 1.0 + jitter), w('gamma', 1.8, 2.2)], CFG);
      assert.strictEqual(say(s), 'alpha beta gamma', `jitter ${jitter}`);
    }
  });

  test('a real repetition inside one chunk is kept', () => {
    const s = mergeTimed(initialStitch(), spec(0, 0, 3), [w('very', 0.2, 0.5), w('very', 0.6, 0.9), w('good', 1.0, 1.4)], CFG);
    assert.strictEqual(say(s), 'very very good');
  });

  test('a real repetition across a seam more than the tolerance apart is kept', () => {
    let s = mergeTimed(initialStitch(), spec(0, 0, 3), [w('very', 1.0, 1.4)], CFG);
    s = mergeTimed(s, spec(1, 1, 5), [w('very', 1.0, 1.4), w('good', 1.6, 2.0)], CFG);
    assert.strictEqual(say(s), 'very very good');
  });

  test('the final chunk commits the held-back words', () => {
    let s = mergeTimed(initialStitch(), spec(0, 0, 3), [w('one', 0.2, 0.5), w('two', 2.8, 3.0)], CFG);
    assert.strictEqual(view(s, 'timestamps').tentative, 'two');
    s = mergeTimed(s, spec(1, 2, 4, true), [w('two', 0.8, 1.0), w('three', 1.2, 1.6)], CFG);
    assert.deepStrictEqual(view(s, 'timestamps'), { committed: 'one two three', tentative: '' });
  });

  test('held-back words still count in the final text when no final chunk ran', () => {
    const s = mergeTimed(initialStitch(), spec(0, 0, 3), [w('one', 0.2, 0.5), w('two', 2.8, 3.0)], CFG);
    assert.strictEqual(finalText(s, 'timestamps'), 'one two');
  });

  test('an empty chunk changes nothing', () => {
    const s = mergeTimed(initialStitch(), spec(0, 0, 3), [w('one', 0.2, 0.5)], CFG);
    assert.strictEqual(mergeTimed(s, spec(1, 2, 6), [], CFG), s);
    assert.strictEqual(mergeText(s, '  '), s);
  });

  test('words empty but text present is appended as text', () => {
    let s = mergeTimed(initialStitch(), spec(0, 0, 3), [w('one', 0.2, 0.5)], CFG);
    s = mergeText(s, 'two three');
    assert.strictEqual(finalText(s, 'timestamps'), 'one two three');
  });

  test('"Hello," and "hello" are the same word at a seam', () => {
    assert.ok(sameWord('Hello,', 'hello'));
    assert.ok(!sameWord('hello', 'help'));
    let s = mergeTimed(initialStitch(), spec(0, 0, 3), [w('Hello,', 1.0, 1.4)], CFG);
    s = mergeTimed(s, spec(1, 1, 5), [w('hello', 0.1, 0.5), w('there', 1.0, 1.4)], CFG);
    assert.strictEqual(say(s), 'Hello, there');
  });

  test('chunk-relative times are moved by fromS', () => {
    const s = mergeTimed(initialStitch(), spec(1, 10, 14, true), [w('late', 0.5, 0.9)], CFG);
    assert.strictEqual(s.committed[0].start_time, 10.5);
    assert.strictEqual(s.committed[0].end_time, 10.9);
    assert.strictEqual(s.committedEndS, 10.9);
  });
});

describe('text stitching', () => {
  test('chunk texts join with one space and no repair', () => {
    let s = mergeText(initialStitch(), ' first part');
    s = mergeText(s, 'second part ');
    assert.strictEqual(finalText(s, 'text'), 'first part second part');
  });

  test('an empty chunk is a no-op', () => {
    const s = mergeText(initialStitch(), 'a');
    assert.strictEqual(mergeText(s, ''), s);
  });

  test('a repetition across a seam is kept', () => {
    const s = mergeText(mergeText(initialStitch(), 'very'), 'very good');
    assert.strictEqual(finalText(s, 'text'), 'very very good');
  });
});

describe('failed chunks', () => {
  test('markFailed counts and keeps the prior text', () => {
    let s = mergeTimed(initialStitch(), spec(0, 0, 3), [w('kept', 0.2, 0.5), w('edge', 2.8, 3.0)], CFG);
    s = markFailed(s, spec(1, 2, 6));
    assert.strictEqual(s.failedChunks, 1);
    assert.strictEqual(finalText(s, 'timestamps'), 'kept edge');
    s = markFailed(mergeText(initialStitch(), 'prior'), spec(0, 0, 8));
    assert.strictEqual(s.failedChunks, 1);
    assert.strictEqual(finalText(s, 'text'), 'prior');
  });
});
