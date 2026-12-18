import { test, describe } from 'node:test';
import assert from 'node:assert';
const { transcribeLong, planRecordedWindows, mergeByText, DEFAULT_LIMITS } = await import('../app/renderer/app/recorded/long-transcribe.ts');

const SR = 16000;
/** `s` seconds of audible audio. */
const audio = (s) => new Float32Array(Math.round(s * SR)).fill(0.1);
const LIMITS = { singlePassMaxS: 90, chunkS: 30, contextS: 2 };
const span = (w) => [Math.round((w.fromS) * 100) / 100, Math.round((w.toS) * 100) / 100];

describe('window plan', () => {
  test('30 s chunks with 2 s context per side, none before the start or after the end', () => {
    const plan = planRecordedWindows(100, LIMITS);
    assert.deepStrictEqual(plan.map(span), [[0, 32], [28, 62], [58, 92], [88, 100]]);
    assert.deepStrictEqual(plan.map((w) => [w.lo, w.hi]), [[-Infinity, 30], [30, 60], [60, 90], [90, Infinity]]);
  });
  test('a tail shorter than 0.16 s is folded into the previous chunk', () => {
    const plan = planRecordedWindows(90.1, LIMITS);
    assert.strictEqual(plan.length, 3);
    assert.strictEqual(plan.at(-1).toS, 90.1);
  });
  test('built-in default is 90 / 30 / 2', () => {
    assert.deepStrictEqual(DEFAULT_LIMITS, { singlePassMaxS: 90, chunkS: 30, contextS: 2 });
  });
});

describe('transcribeLong', () => {
  test('short audio is one pass, without word timestamps', async () => {
    const calls = [];
    const r = await transcribeLong(audio(80), null, async (w, o) => { calls.push([w.length, o.words]); return { text: 'all of it' }; });
    assert.deepStrictEqual(calls, [[80 * SR, false]]);
    assert.strictEqual(r.text, 'all of it');
  });

  test('long audio: windows are decoded in order, one at a time, asking for words', async () => {
    let active = 0; const lens = [];
    await transcribeLong(audio(100), LIMITS, async (w, o) => {
      assert.strictEqual(active, 0, 'no batching'); active++;
      assert.strictEqual(o.words, true);
      lens.push(w.length / SR); await null; active--;
      return { text: 'x', words: [{ text: 'x', start_time: 3, end_time: 3.2 }] };
    });
    assert.deepStrictEqual(lens, [32, 34, 34, 12]);
  });

  test('each decode gets its own copy of the audio (a decoder may transfer the buffer)', async () => {
    const pcm = audio(100);
    await transcribeLong(pcm, LIMITS, async (w) => { w.fill(9); return { text: 'x' }; });
    assert.ok(pcm.every((v) => Math.abs(v - 0.1) < 1e-6));
  });

  test('timed words: a word belongs to the window that owns its midpoint, exactly once', async () => {
    // one word per absolute second across 0..70 s; every window "hears" all words inside it
    const limits = { singlePassMaxS: 10, chunkS: 30, contextS: 2 };
    let k = 0;
    const froms = [0, 28, 58];
    const r = await transcribeLong(audio(70), limits, async (w) => {
      const from = froms[k++]; const words = [];
      for (let s = 0; s < w.length / SR - 0.5; s++) words.push({ text: `w${from + s}`, start_time: s + 0.1, end_time: s + 0.5 });
      return { text: words.map((x) => x.text).join(' '), words };
    });
    assert.strictEqual(r.text, Array.from({ length: 70 }, (_, i) => `w${i}`).join(' '));
  });

  test('no timestamps: windows are joined on their overlapping words', async () => {
    const limits = { singlePassMaxS: 10, chunkS: 30, contextS: 2 };
    const texts = [
      'the quick brown fox jumps over the lazy dog near the',
      'dog near the river and then it sleeps until the morning',
      'until the morning comes again',
    ];
    let k = 0;
    const r = await transcribeLong(audio(70), limits, async () => ({ text: texts[k++] }));
    assert.strictEqual(r.text, 'the quick brown fox jumps over the lazy dog near the river and then it sleeps until the morning comes again');
  });

  test('mergeByText: punctuation and case do not break the match, and no match keeps everything', () => {
    assert.strictEqual(mergeByText('We met on Tuesday.', 'on tuesday and left'), 'We met on Tuesday. and left');
    assert.strictEqual(mergeByText('alpha beta', 'gamma delta'), 'alpha beta gamma delta');
    assert.strictEqual(mergeByText('', 'gamma'), 'gamma');
    assert.strictEqual(mergeByText('alpha', ''), 'alpha');
  });

  test('a window with speech that returns nothing is retried once with more context', async () => {
    const lens = [];
    const r = await transcribeLong(audio(100), LIMITS, async (w) => {
      lens.push(w.length / SR);
      return { text: lens.length === 2 ? '' : `t${lens.length}` };
    });
    assert.strictEqual(lens.length, 5, 'four windows plus one retry');
    assert.ok(lens[2] > lens[1], 'the retry is longer');
    assert.match(r.text, /t3/);
  });

  test('a silent window is not retried', async () => {
    let n = 0;
    await transcribeLong(new Float32Array(100 * SR), LIMITS, async () => { n++; return { text: '' }; });
    assert.strictEqual(n, 4);
  });

  test('a single pass that comes back empty on long speech falls back to windows', async () => {
    const lens = [];
    const r = await transcribeLong(audio(70), LIMITS, async (w) => {
      lens.push(w.length / SR);
      return { text: w.length / SR > 40 ? '' : 'ok' };
    });
    assert.strictEqual(lens[0], 70);
    assert.ok(lens.length > 1);
    assert.match(r.text, /ok/);
  });

  test('a failed decode throws', async () => {
    await assert.rejects(transcribeLong(audio(100), LIMITS, async () => { throw new Error('boom'); }), /boom/);
  });

  test('limits that make no sense fall back to the defaults', async () => {
    const lens = [];
    await transcribeLong(audio(100), { singlePassMaxS: 0, chunkS: 0, contextS: -1 }, async (w) => { lens.push(w.length / SR); return { text: 'x' }; });
    assert.deepStrictEqual(lens, [32, 34, 34, 12]);
  });
});

describe('batched windows (limits.batch)', () => {
  const run = async (limits, { fail = false, empty = false } = {}) => {
    const batches = []; const singles = [];
    let k = 0;
    const r = await transcribeLong(audio(100), limits, async (w) => { singles.push(w.length / SR); return { text: `s${k++}` }; },
      async (ws, o) => {
        batches.push([ws.length, o.words]);
        if (fail) throw new Error('boom');
        return ws.map((_w, i) => ({ text: empty && i === 0 ? '' : `b${batches.length}${i}` }));
      });
    return { r, batches, singles };
  };

  test('windows go in groups of limits.batch, in order, asking for words', async () => {
    const { r, batches, singles } = await run({ ...LIMITS, batch: 3 });
    assert.deepStrictEqual(batches, [[3, true], [1, true]]);
    assert.strictEqual(singles.length, 0);
    assert.strictEqual(r.text, 'b10 b11 b12 b20');
  });
  test('no limit (or 1) never calls the batch decoder', async () => {
    for (const limits of [LIMITS, { ...LIMITS, batch: 1 }]) {
      const { batches, singles } = await run(limits);
      assert.deepStrictEqual([batches.length, singles.length], [0, 4]);
    }
  });
  test('a window that had sound and came back empty is retried alone', async () => {
    const { r, singles } = await run({ ...LIMITS, batch: 4 }, { empty: true });
    assert.strictEqual(singles.length, 1);
    assert.strictEqual(r.text, 's0 b11 b12 b13');
  });
  test('a batch call that fails is decoded window by window', async () => {
    const { r, singles } = await run({ ...LIMITS, batch: 4 }, { fail: true });
    assert.strictEqual(singles.length, 4);
    assert.strictEqual(r.text, 's0 s1 s2 s3');
  });
  test('short audio stays a single pass', async () => {
    let batched = 0;
    await transcribeLong(audio(20), { ...LIMITS, batch: 8 }, async () => ({ text: 'x' }), async () => { batched++; return []; });
    assert.strictEqual(batched, 0);
  });
});
