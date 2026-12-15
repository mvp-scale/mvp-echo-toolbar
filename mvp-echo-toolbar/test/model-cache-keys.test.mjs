/**
 * The keys name which model and variant last loaded. They no longer trigger any
 * wipe: pruning happens only after a load (test/c-failure-renderer.test.mjs).
 * The fp32 string is kept as it was, since existing installs already hold it.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert';

const { CACHE_KEYS } = await import('../app/renderer/app/webgpu/model-cache.ts');

describe('model cache keys', () => {
  test('fp32 keeps the ORIGINAL key, so existing installs never re-download', () => {
    // Do not "fix" this string. It is the value already written to every
    // existing user's localStorage; changing it wipes their 2.3GB cache.
    assert.strictEqual(CACHE_KEYS.fp32, 'model:parakeet-tdt-0.6b-v2:1');
  });

  test('fp16 uses a DIFFERENT key from fp32', () => {
    assert.notStrictEqual(CACHE_KEYS.fp16, CACHE_KEYS.fp32,
      'identical keys would leave 2.3GB of fp32 weights behind forever');
  });

  test('every key carries the model: prefix the migration logic keys on', () => {
    // prepareModelCache treats a stored value WITHOUT this prefix as a legacy
    // app-version string and migrates it silently. A key missing the prefix
    // would therefore never trigger a wipe when it should.
    for (const [variant, key] of Object.entries(CACHE_KEYS)) {
      assert.ok(key.startsWith('model:'), `${variant} key must start with "model:" — got "${key}"`);
    }
  });

  test('the keys name the model, so a future model change is visibly a new key', () => {
    for (const [variant, key] of Object.entries(CACHE_KEYS)) {
      assert.match(key, /parakeet-tdt-0\.6b-v2/, `${variant} key must identify the model`);
    }
  });
});
