/**
 * fp16 that has loaded on this machine is not condemned by later failures: a
 * full GPU or a damaged file must not start a 2.4GB fp32 download. The way out
 * for a real breakage (a driver update) needs repeated evidence spread in time.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert';

const { createFp16Verdict, FP16_MARKER_KEY, FP16_STRIKES_TO_RETIRE, FP16_RETIRE_SPACING_MS } =
  await import('../app/renderer/app/webgpu/fp16-verdict.ts');

const memory = () => {
  const map = new Map();
  return {
    map,
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
  };
};

const quiet = (fn) => {
  const { warn, log } = console;
  Object.assign(console, { warn() {}, log() {} });
  try { return fn(); } finally { Object.assign(console, { warn, log }); }
};

const HOUR = 60 * 60 * 1000;
const clock = () => {
  const c = { t: Date.UTC(2026, 0, 1), now: () => c.t };
  return c;
};
/** What used to condemn: two capability failures in a row. */
const twice = (v) => [v.noteFailure('fp16', 'capability'), v.noteFailure('fp16', 'capability')];

describe('fp16 has loaded here', () => {
  test('after one load, no number of failures in the same sitting condemns it', () => quiet(() => {
    const storage = memory();
    const c = clock();
    createFp16Verdict(storage, c.now).noteSuccess('fp16');
    for (let launch = 0; launch < 10; launch++) {
      const v = createFp16Verdict(storage, c.now);
      for (let i = 0; i < 6; i++) assert.strictEqual(v.noteFailure('fp16', 'capability'), false);
      assert.strictEqual(v.isBroken(), false);
      c.t += 60 * 1000;
    }
  }));

  test('only an fp16 load leaves the marker', () => quiet(() => {
    const storage = memory();
    const v = createFp16Verdict(storage);
    v.noteSuccess('fp32');
    assert.strictEqual(storage.map.has(FP16_MARKER_KEY), false);
    assert.deepStrictEqual(twice(v), [false, true]);
    assert.strictEqual(storage.map.size, 0, 'a verdict is never persisted');
  }));

  test('way out: breakage seen on separate occasions, spaced apart, retires the marker', () => quiet(() => {
    assert.ok(FP16_STRIKES_TO_RETIRE >= 3 && FP16_RETIRE_SPACING_MS >= 12 * HOUR);
    const storage = memory();
    const c = clock();
    createFp16Verdict(storage, c.now).noteSuccess('fp16');
    for (let n = 1; n < FP16_STRIKES_TO_RETIRE; n++) {
      assert.deepStrictEqual(twice(createFp16Verdict(storage, c.now)), [false, false]);
      c.t += FP16_RETIRE_SPACING_MS;
    }
    const v = createFp16Verdict(storage, c.now);
    assert.deepStrictEqual(twice(v), [false, true]);
    assert.strictEqual(v.isBroken(), true);
    assert.strictEqual(storage.map.has(FP16_MARKER_KEY), false);
    // The ordinary rule applies from here on.
    assert.deepStrictEqual(twice(createFp16Verdict(storage, c.now)), [false, true]);
  }));

  test('one app left running reaches the way out too', () => quiet(() => {
    const storage = memory();
    const c = clock();
    const v = createFp16Verdict(storage, c.now);
    v.noteSuccess('fp16');
    const verdicts = [];
    for (let n = 0; n < FP16_STRIKES_TO_RETIRE; n++) {
      verdicts.push(twice(v)[1]);
      c.t += FP16_RETIRE_SPACING_MS;
    }
    assert.deepStrictEqual(verdicts, [...Array(FP16_STRIKES_TO_RETIRE - 1).fill(false), true]);
  }));

  test('a success in between starts the count again', () => quiet(() => {
    const storage = memory();
    const c = clock();
    createFp16Verdict(storage, c.now).noteSuccess('fp16');
    for (let n = 0; n < FP16_STRIKES_TO_RETIRE * 3; n++) {
      const v = createFp16Verdict(storage, c.now);
      assert.deepStrictEqual(twice(v), [false, false]);
      c.t += FP16_RETIRE_SPACING_MS;
      if (n % (FP16_STRIKES_TO_RETIRE - 1) === 0) v.noteSuccess('fp16');
    }
  }));

  test('timeouts, transport, unknown and cancelled never count toward the way out', () => quiet(() => {
    const storage = memory();
    const c = clock();
    createFp16Verdict(storage, c.now).noteSuccess('fp16');
    for (let n = 0; n < 10; n++) {
      const v = createFp16Verdict(storage, c.now);
      for (const kind of ['transport', 'unknown', 'cancelled', 'transport']) {
        assert.strictEqual(v.noteFailure('fp16', kind), false);
      }
      // A single capability failure is not an occasion either.
      v.noteFailure('fp16', 'capability');
      v.noteFailure('fp16', 'transport');
      c.t += FP16_RETIRE_SPACING_MS;
    }
    const v = createFp16Verdict(storage, c.now);
    assert.deepStrictEqual(twice(v), [false, false], 'this is only the first occasion');
  }));

  test('a clock set backwards adds nothing', () => quiet(() => {
    const storage = memory();
    const c = clock();
    createFp16Verdict(storage, c.now).noteSuccess('fp16');
    twice(createFp16Verdict(storage, c.now));
    for (let n = 0; n < 6; n++) {
      c.t -= 48 * HOUR;
      assert.deepStrictEqual(twice(createFp16Verdict(storage, c.now)), [false, false]);
    }
  }));

  test('a damaged marker still counts as loaded', () => quiet(() => {
    const storage = memory();
    storage.setItem(FP16_MARKER_KEY, 'not json');
    assert.deepStrictEqual(twice(createFp16Verdict(storage)), [false, false]);
  }));

  test('the default storage is localStorage', () => quiet(() => {
    const before = globalThis.localStorage;
    globalThis.localStorage = memory();
    try {
      createFp16Verdict().noteSuccess('fp16');
      assert.deepStrictEqual(twice(createFp16Verdict()), [false, false]);
    } finally { globalThis.localStorage = before; }
  }));

  test('storage that throws: no crash, and a load this session still protects fp16', () => quiet(() => {
    const broken = {
      getItem() { throw new Error('denied'); },
      setItem() { throw new Error('denied'); },
      removeItem() { throw new Error('denied'); },
    };
    assert.deepStrictEqual(twice(createFp16Verdict(broken)), [false, true], 'nothing known: the ordinary rule');
    const v = createFp16Verdict(broken);
    v.noteSuccess('fp16');
    assert.deepStrictEqual(twice(v), [false, false]);
  }));

  test('no localStorage at all: no crash', () => quiet(() => {
    const before = globalThis.localStorage;
    delete globalThis.localStorage;
    try {
      const v = createFp16Verdict();
      assert.deepStrictEqual(twice(v), [false, true]);
      v.noteSuccess('fp16');
      assert.strictEqual(v.isBroken(), false);
    } finally { globalThis.localStorage = before; }
  }));
});
