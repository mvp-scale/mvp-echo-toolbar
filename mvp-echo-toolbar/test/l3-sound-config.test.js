/** UX-12 — main saves volume and mute with the app config, and tells the capture window. */
const { test, describe, afterEach } = require('node:test');
const assert = require('node:assert');
const { loadMain, loadPreload } = require('./l3-main-harness');

const cleanups = [];
afterEach(() => { while (cleanups.length) cleanups.pop()(); });
const start = (t, o = {}) => loadMain({ t, cleanups, ...o });

describe('UX-12 — app-config sound keys', () => {
  test('the default is full volume, not muted: also for a config saved before these keys', async (t) => {
    const h = await start(t, { files: { 'app-config.json': JSON.stringify({ shortcut: 'Ctrl+Alt+Q' }) } });
    const config = await h.invoke('app-config:get');
    assert.strictEqual(config.soundVolume, 100);
    assert.strictEqual(config.soundMuted, false);
  });

  test('a change is saved and pushed to the capture window', async (t) => {
    const h = await start(t);
    assert.strictEqual((await h.invoke('app-config:set', { soundVolume: 40 })).success, true);
    assert.strictEqual(h.read('app-config.json').soundVolume, 40);
    assert.deepStrictEqual(h.sent('sound:settings'), [['sound:settings', { soundVolume: 40, soundMuted: false }]]);
    await h.invoke('app-config:set', { soundMuted: true });
    assert.deepStrictEqual(h.sent('sound:settings').at(-1), ['sound:settings', { soundVolume: 40, soundMuted: true }]);
  });

  test('other settings push nothing', async (t) => {
    const h = await start(t);
    await h.invoke('app-config:set', { micIdleReleaseMs: 60000 });
    assert.deepStrictEqual(h.sent('sound:settings'), []);
  });

  test('bad values are refused on save and defaulted on load', async (t) => {
    const h = await start(t, { files: { 'app-config.json': JSON.stringify({ soundVolume: 500, soundMuted: 'yes' }) } });
    const config = await h.invoke('app-config:get');
    assert.deepStrictEqual([config.soundVolume, config.soundMuted], [100, false]);
    for (const bad of [{ soundVolume: -1 }, { soundVolume: 101 }, { soundVolume: '50' }, { soundVolume: NaN }, { soundMuted: 1 }]) {
      assert.strictEqual((await h.invoke('app-config:set', bad)).success, false, JSON.stringify(bad));
    }
    assert.deepStrictEqual(h.sent('sound:settings'), []);
  });

  test('the preload hands the push to the page', () => {
    const { exposed, emit } = loadPreload();
    const got = [];
    const off = exposed.electronAPI.onSoundSettings((s) => got.push(s));
    emit('sound:settings', { soundVolume: 25, soundMuted: false });
    off();
    emit('sound:settings', { soundVolume: 75, soundMuted: false });
    assert.deepStrictEqual(got, [{ soundVolume: 25, soundMuted: false }]);
  });
});
