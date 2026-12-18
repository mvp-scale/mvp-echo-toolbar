/** Wave 4 lane S: sherpa CPU thread default = clamp(floor(cores/2), 2, 8); engine-config override wins; bad override is loud. */
const { test } = require('node:test');
const assert = require('node:assert');
const { defaultSherpaThreads, resolveThreads, DEFAULT_THREADS } = require('../app/stt/adapters/loaders/sherpa-process');

test('default is clamp(floor(cores/2), 2, 8)', () => {
  const want = { 1: 2, 2: 2, 4: 2, 8: 4, 16: 8, 24: 8, 32: 8 };
  for (const [c, n] of Object.entries(want)) assert.strictEqual(defaultSherpaThreads(Number(c)), n, `cores ${c}`);
  assert.strictEqual(defaultSherpaThreads(undefined), 2);
});

test('override wins over the row pin and the default', () => {
  assert.strictEqual(resolveThreads({ override: 6, rowValue: 4, sherpa: true, cores: 32 }), 6);
});

test('invalid override is ignored and logged', () => {
  for (const bad of [0, -1, 2.5, '8', 65, NaN, true]) {
    const warns = [];
    assert.strictEqual(resolveThreads({ override: bad, sherpa: true, cores: 16, warn: (m) => warns.push(m) }), 8, String(bad));
    assert.strictEqual(warns.length, 1);
  }
});

test('a row pin is honoured; sherpa rows without one use the core default; other loaders keep 4', () => {
  assert.strictEqual(resolveThreads({ rowValue: 3, sherpa: true, cores: 32 }), 3);
  assert.strictEqual(resolveThreads({ sherpa: true, cores: 16 }), 8);
  assert.strictEqual(resolveThreads({ sherpa: false, cores: 32 }), DEFAULT_THREADS);
});
