const { test } = require('node:test');
const assert = require('node:assert');
const { spawn } = require('child_process');
const { trackChild, killAllChildren, liveChildCount } = require('../app/main/child-registry');

const sleeper = () => spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
const closed = (child) => new Promise((r) => child.once('close', (code, signal) => r(signal ?? code)));

test('killAllChildren ends every live tracked process', async () => {
  const a = trackChild(sleeper());
  const b = trackChild(sleeper());
  const ends = Promise.all([closed(a), closed(b)]);
  assert.strictEqual(liveChildCount(), 2);
  assert.strictEqual(killAllChildren(), 2);
  assert.strictEqual((await ends).length, 2);
  assert.strictEqual(liveChildCount(), 0);
});

test('a child that ends by itself is forgotten', async () => {
  const child = trackChild(spawn(process.execPath, ['-e', ''], { stdio: 'ignore' }));
  await closed(child);
  assert.strictEqual(liveChildCount(), 0);
  assert.strictEqual(killAllChildren(), 0);
});

test('a spawn that never happened is forgotten', async () => {
  const child = trackChild(spawn('/nonexistent/binary-xyz'));
  await new Promise((r) => child.once('close', r));
  assert.strictEqual(liveChildCount(), 0);
});
