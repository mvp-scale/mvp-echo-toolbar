/**
 * Off switches reach the windows: the REAL main builds each window's argv
 * (rendererFlags), the REAL preload parses it, and the REAL renderer switchOn()
 * is asked about the result.
 */
const { test, describe, afterEach } = require('node:test');
const assert = require('node:assert');
const { loadMain, loadPreload } = require('./l3-main-harness');
const { SWITCHES, ALL_OFF } = require('../app/main/switches');

const NAMES = Object.keys(SWITCHES);
const cleanups = [];
afterEach(() => { while (cleanups.length) cleanups.pop()(); });

/** What a renderer's argv looks like before additionalArguments are appended. */
const CHROMIUM_ARGV = ['/proc/self/exe', '--type=renderer', '--user-data-dir=/tmp/x'];

/** Launch main with these flags; return what each of its windows would see. */
async function windowsSee(t, { argv = [], env = {} } = {}) {
  const saved = {};
  for (const [k, v] of Object.entries(env)) { saved[k] = process.env[k]; process.env[k] = v; }
  cleanups.push(() => { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });
  // No welcome-config: the welcome window is created too.
  const h = await loadMain({ t, cleanups, argv, welcome: true });
  h.openPopup();
  assert.ok(h.windows.length >= 3, `capture, welcome and popup windows, got ${h.windows.length}`);
  const { switchOn } = await import('../app/renderer/app/switches.ts');
  return h.windows.map((w) => {
    const { exposed } = loadPreload([...CHROMIUM_ARGV, ...w.opts.webPreferences.additionalArguments]);
    const hadWindow = Object.hasOwn(globalThis, 'window');
    const previous = globalThis.window;
    globalThis.window = { electronAPI: exposed.electronAPI };
    try {
      return {
        off: NAMES.filter((name) => !switchOn(name)),
        reported: [...exposed.electronAPI.switchesOff],
        modelStore: exposed.electronAPI.modelStoreEnabled,
      };
    } finally {
      if (hadWindow) globalThis.window = previous; else delete globalThis.window;
    }
  });
}

const all = (seen, expected) => {
  for (const w of seen) {
    assert.deepStrictEqual(w.off, expected);
    assert.deepStrictEqual(w.reported, expected, 'the names arrive exactly, camelCase intact');
  }
};

describe('off switches reach every window', () => {
  test('with no flags everything is on and the model store is enabled', async (t) => {
    const seen = await windowsSee(t);
    all(seen, []);
    assert.ok(seen.every((w) => w.modelStore === true));
  });

  for (const name of NAMES) {
    test(`${SWITCHES[name].flag} turns off ${name} and nothing else`, async (t) => {
      all(await windowsSee(t, { argv: [SWITCHES[name].flag] }), [name]);
    });
  }

  test('two flags together', async (t) => {
    all(await windowsSee(t, { argv: ['--no-mic-salvage', '--no-hotkey-regrant'] }), ['hotkeyRegrant', 'micSalvage']);
  });

  test(`the master switch ${ALL_OFF.flag} turns every one off`, async (t) => {
    all(await windowsSee(t, { argv: [ALL_OFF.flag] }), NAMES);
  });

  test('the env var forms travel the same way', async (t) => {
    all(await windowsSee(t, { env: { [SWITCHES.gpuLossReload.env]: '0' } }), ['gpuLossReload']);
  });

  test('the master env var', async (t) => {
    all(await windowsSee(t, { env: { [ALL_OFF.env]: '1' } }), NAMES);
  });

  test('--no-model-store reaches the preload, alone and with a switch', async (t) => {
    const seen = await windowsSee(t, { argv: ['--no-model-store', '--no-model-prune'] });
    all(seen, ['modelPrune']);
    assert.ok(seen.every((w) => w.modelStore === false));
  });
});
