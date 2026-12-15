/** The volume/mute control is removed: old saved keys are ignored and scrubbed, never acted on. */
const { test, describe, afterEach } = require('node:test');
const assert = require('node:assert');
const { loadMain } = require('./l3-main-harness');

const cleanups = [];
afterEach(() => { while (cleanups.length) cleanups.pop()(); });
const start = (t, o = {}) => loadMain({ t, cleanups, ...o });

describe('app-config: retired sound keys', () => {
  test('a config saved with a volume and a mute loads without either; other settings survive', async (t) => {
    const h = await start(t, {
      files: { 'app-config.json': JSON.stringify({ shortcut: 'Ctrl+Alt+Q', soundVolume: 0, soundMuted: true }) },
    });
    const config = await h.invoke('app-config:get');
    assert.strictEqual('soundVolume' in config, false);
    assert.strictEqual('soundMuted' in config, false);
    assert.strictEqual(config.shortcut, 'Ctrl+Alt+Q');
  });

  test('bad old values no longer matter either: nothing is defaulted back in', async (t) => {
    const h = await start(t, { files: { 'app-config.json': JSON.stringify({ soundVolume: 500, soundMuted: 'yes' }) } });
    const config = await h.invoke('app-config:get');
    assert.deepStrictEqual([config.soundVolume, config.soundMuted], [undefined, undefined]);
  });

  test('other settings still save and push nothing to the capture window', async (t) => {
    const h = await start(t);
    assert.strictEqual((await h.invoke('app-config:set', { micIdleReleaseMs: 60000 })).success, true);
    assert.deepStrictEqual(h.sent('sound:settings'), []);
  });
});
