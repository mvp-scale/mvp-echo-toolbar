/**
 * Items 25 & 26 — the IPC surface must agree with itself.
 *
 * Three lists have to match and nothing enforced it:
 *   1. ipcMain.handle(...) registrations   (main-simple.js, engine-manager.js)
 *   2. the preload allowlist               (preload.js)
 *   3. renderer invoke(...) call sites     (app/renderer/**)
 *
 * When they drift the failure is SILENT. preload's invoke() returns undefined
 * for a channel that is not on the allowlist — no throw, no warning — and every
 * consumer reads undefined as "no config yet". A typo'd or newly added channel
 * therefore looks like an empty response rather than a mistake.
 *
 * This is checked by reading source rather than running anything: the three
 * lists are all statically visible, so the whole class is catchable with no
 * jsdom, no Electron, and no new dependency.
 */

const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

/** Every file under a directory matching an extension list. */
function walk(dir, exts, out = []) {
  for (const entry of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
    const rel = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(rel, exts, out);
    else if (exts.some((e) => entry.name.endsWith(e))) out.push(rel);
  }
  return out;
}

const matchAll = (src, re) => [...src.matchAll(re)].map((m) => m[1]);

// ── The three lists ────────────────────────────────────────────────────────

const HANDLER_SOURCES = [
  'app/main/main-simple.js', 'app/main/model-ipc.js', 'app/main/model-selection.js', 'app/main/live-ipc.js', 'app/main/live-panel-window.js', 'app/main/gpu-record.js', 'app/stt/engine-manager.js',
];

const handlers = new Set(
  HANDLER_SOURCES.flatMap((f) => matchAll(read(f), /ipcMain\.handle\(\s*['"]([^'"]+)['"]/g)),
);

const preloadSrc = read('app/preload/preload.js');
/** The live panel has a preload of its own, with nothing but its own channels. */
const panelPreloadSrc = read('app/preload/panel-preload.js');

/** The allowlist array in preload's `electron` bridge. */
const allowlist = new Set(
  (preloadSrc.match(/const validChannels\s*=\s*\[([\s\S]*?)\]/) || [, ''])[1]
    .split(',')
    .map((s) => s.trim().replace(/^['"]|['"]$/g, ''))
    .filter(Boolean),
);

/** Channels preload itself invokes on the renderer's behalf (electronAPI bridge). */
const preloadInvokes = new Set([preloadSrc, panelPreloadSrc].flatMap((src) => matchAll(src, /ipcRenderer\.invoke\(\s*['"]([^'"]+)['"]/g)));

/** Channels the renderer invokes directly through the allowlisted bridge. */
const rendererInvokes = new Set(
  walk('app/renderer', ['.ts', '.tsx']).flatMap((f) =>
    matchAll(read(f), /\.invoke\(\s*['"]([^'"]+)['"]/g),
  ),
);

// ── Contracts ──────────────────────────────────────────────────────────────

describe('IPC contract — the three lists must agree', () => {
  test('the lists were actually parsed (guards against a vacuous suite)', () => {
    // Without this, a regex that silently stops matching turns every assertion
    // below into "no items, therefore no failures".
    assert.ok(handlers.size > 10, `expected many handlers, parsed ${handlers.size}`);
    assert.ok(allowlist.size > 5, `expected an allowlist, parsed ${allowlist.size}`);
    assert.ok(rendererInvokes.size > 5, `expected renderer invokes, parsed ${rendererInvokes.size}`);
  });

  test('every channel the renderer invokes has a main-process handler', () => {
    const missing = [...rendererInvokes].filter((c) => !handlers.has(c));

    assert.deepStrictEqual(missing, [],
      `renderer invokes channels with no ipcMain.handle: ${missing.join(', ')}`);
  });

  test('every channel the renderer invokes is on the preload allowlist', () => {
    // Not being listed does not error — invoke() falls off the end and returns
    // undefined, which consumers read as "no config yet".
    const blocked = [...rendererInvokes].filter((c) => !allowlist.has(c));

    assert.deepStrictEqual(blocked, [],
      `renderer invokes channels the preload allowlist silently drops: ${blocked.join(', ')}`);
  });

  test('every channel preload invokes on the renderer\'s behalf has a handler', () => {
    const missing = [...preloadInvokes].filter((c) => !handlers.has(c));

    assert.deepStrictEqual(missing, [],
      `preload invokes channels with no ipcMain.handle: ${missing.join(', ')}`);
  });

  test('the allowlist contains no channel that has no handler', () => {
    const orphans = [...allowlist].filter((c) => !handlers.has(c));

    assert.deepStrictEqual(orphans, [],
      `allowlisted but unhandled (dead or renamed): ${orphans.join(', ')}`);
  });
});

describe('IPC contract — no handler without a caller', () => {
  // ipc-deadlines.ts only tables a deadline per channel; that is not a call.
  const sources = walk('app/renderer', ['.ts', '.tsx'])
    .filter((f) => !f.endsWith('ipc-deadlines.ts'))
    .map(read).join('\n');

  /** electronAPI methods and the channels each one invokes. */
  const api = preloadSrc.slice(
    preloadSrc.indexOf("exposeInMainWorld('electronAPI'"), preloadSrc.indexOf("exposeInMainWorld('electron',"));
  const methods = api.split(/^ {2}(?=[A-Za-z]\w*:)/m).slice(1).map((part) => ({
    name: part.slice(0, part.indexOf(':')),
    channels: matchAll(part, /ipcRenderer\.invoke\(\s*['"]([^'"]+)['"]/g),
  }));
  // The picker's calls go through `window.electron.model.<verb>` (preload's `model` block).
  const modelBlock = preloadSrc.slice(preloadSrc.indexOf('  model: {'), preloadSrc.indexOf('  ipcRenderer: {'));
  for (const part of modelBlock.split(/^ {4}(?=[A-Za-z]\w*:)/m).slice(1)) {
    methods.push({
      name: part.slice(0, part.indexOf(':')),
      channels: matchAll(part, /ipcRenderer\.invoke\(\s*['"]([^'"]+)['"]/g),
    });
  }
  const used = (name) => new RegExp(`\\.\\s*${name}\\b`).test(sources);
  // Main-side capability the approved toolbar has no control for (it has no Re-download): a select downloads
  // through the same installer. Kept, and listed here so anything else unused still fails.
  const NO_CONTROL = { channels: ['model:install'], methods: ['install'] };

  test('the methods were parsed', () => {
    assert.ok(methods.length > 15, `parsed ${methods.length}`);
    assert.ok(methods.some((m) => m.name === 'copyToClipboard' && m.channels.includes('copy-to-clipboard')));
  });

  test('every handler is invoked by the renderer, directly or through a preload method it uses', () => {
    const dead = [...handlers].filter((channel) =>
      !NO_CONTROL.channels.includes(channel)
      && !new RegExp(`['"\`]${channel}['"\`]`).test(sources)
      && !panelPreloadSrc.includes(`invoke('${channel}'`)
      && !methods.some((m) => m.channels.includes(channel) && used(m.name)));

    assert.deepStrictEqual(dead, [], `handled but never invoked: ${dead.join(', ')}`);
  });

  test('every preload method that invokes a channel is used by the renderer', () => {
    const unused = methods.filter((m) => m.channels.length && !used(m.name) && !NO_CONTROL.methods.includes(m.name))
      .map((m) => m.name);

    assert.deepStrictEqual(unused, [], `exposed but never used: ${unused.join(', ')}`);
  });
});

describe('IPC contract — an unlisted channel must fail loudly', () => {
  test('preload throws rather than returning undefined for an unknown channel', () => {
    // Item 25. The original had no else branch at all, so a typo resolved to
    // undefined and was indistinguishable from an empty result. Asserted against
    // source because the bridge cannot be instantiated outside Electron; it is a
    // weak check, but it guards the exact line that regressed.
    const invokeBody = (preloadSrc.match(/invoke:\s*\([\s\S]*?\n\s{4}\},/) || [''])[0];

    assert.match(invokeBody, /throw new Error/,
      'preload invoke() must throw for a channel that is not allowlisted');
  });
});

describe('the product never tells a user to open a console', () => {
  test('no renderer file points at devtools for information', () => {
    // SettingsPanel rendered "check console for progress" beside a spinning
    // dot — an admission that the only place real progress went was devtools.
    // Deleted; this is what stops it coming back.
    //
    // Source-read for the same reason as the IPC lists above: statically
    // visible, no jsdom, no Electron, no new dependency.
    const offenders = walk('app/renderer', ['.ts', '.tsx'])
      // The approved toolbar's Debug view has one button that opens it on purpose; nothing there sends the user
      // to devtools to learn what the app is doing.
      .filter((f) => !f.endsWith(path.join('components', 'DebugView.tsx')))
      .filter((f) => /check\s+(the\s+)?console|see\s+(the\s+)?console|open\s+(the\s+)?console/i.test(read(f)));

    assert.deepStrictEqual(offenders, [],
      `these ask the user to open a console: ${offenders.join(', ')}`);
  });
});

describe('IPC contract - the model picker channels', () => {
  const { CATALOG_CHANGED, INSTALL_PROGRESS } = require('../app/main/model-ipc');
  const PICKER = ['model:catalog', 'model:cancel', 'model:remove', 'model:select', 'model:get-selection'];

  test('every picker channel has a handler, an allowlist entry and a renderer caller', () => {
    const rendererSrc = walk('app/renderer', ['.ts', '.tsx']).map(read).join('\n');
    for (const c of PICKER) {
      assert.ok(handlers.has(c), `${c} has no ipcMain.handle`);
      assert.ok(allowlist.has(c), `${c} is not on the preload allowlist`);
      // The picker reaches them through window.electron.model.<verb>.
      assert.match(preloadSrc, new RegExp(`ipcRenderer\\.invoke\\('${c}'`), `${c} is not behind a preload method`);
    }
    for (const verb of ['catalog', 'cancel', 'remove']) {
      assert.match(rendererSrc, new RegExp(`\\.${verb}\\(`), `the renderer never calls model.${verb}`);
    }
  });

  test('the pushes main sends are the ones preload listens for', () => {
    assert.strictEqual(CATALOG_CHANGED, 'model:catalog-changed');
    assert.strictEqual(INSTALL_PROGRESS, 'model:install-progress');
    assert.match(preloadSrc, /onCatalogChanged[\s\S]*?ipcRenderer\.on\('model:catalog-changed'/);
    assert.match(preloadSrc, /onInstallProgress[\s\S]*?ipcRenderer\.on\('model:install-progress'/);
  });
});

describe('IPC contract - one selection action', () => {
  test('model:select / model:get-selection are behind preload methods the renderer calls; model:selection is pushed and listened for', () => {
    const rendererSrc = walk('app/renderer', ['.ts', '.tsx']).map(read).join('\n');
    assert.match(preloadSrc, /select: \(modelId\) => ipcRenderer\.invoke\('model:select', modelId\)/);
    assert.doesNotMatch(preloadSrc, /model:activate|activateModel/, 'there is no swap: one model serves both modes');
    assert.match(preloadSrc, /selection: \(\) => ipcRenderer\.invoke\('model:get-selection'/);
    assert.match(preloadSrc, /onSelection[\s\S]*?ipcRenderer\.on\('model:selection'/);
    assert.match(read('app/main/model-selection.js'), /broadcast\('model:selection'/);
    for (const verb of ['select', 'onSelection']) assert.match(rendererSrc, new RegExp(`\\.${verb}\\b`), `the renderer never uses model.${verb}`);
  });

  test('main asks the capture window to load a model through webgpu:load, and preload hands it on', () => {
    assert.match(read('app/main/model-selection.js'), /webContents\.send\('webgpu:load'/);
    assert.match(preloadSrc, /onWebgpuLoad[\s\S]*?ipcRenderer\.on\('webgpu:load'/);
  });

  test('engine:switch-model is gone (EngineManager.switchModel stays, as the wrapper over the same job)', () => {
    assert.ok(!handlers.has('engine:switch-model'));
    assert.ok(!allowlist.has('engine:switch-model'));
  });
});

describe('IPC contract - engine:list-models is gone', () => {
  // The picker reads `model:catalog`; nothing called this handler any more.
  test('no handler, no allowlist entry, no renderer caller', () => {
    assert.ok(!handlers.has('engine:list-models'));
    assert.ok(!allowlist.has('engine:list-models'));
    const callers = walk('app/renderer', ['.ts', '.tsx'])
      .filter((f) => !f.endsWith('ipc-deadlines.ts'))
      .filter((f) => /engine:list-models/.test(read(f)));
    assert.deepStrictEqual(callers, []);
  });
});

describe('IPC contract - live transcribe', () => {
  const { CHANNELS } = require('../app/main/live-ipc');
  const ipcChannels = ['live:transcribe-chunk', 'live:update', 'live:support', 'recorded:capabilities', 'hotkey:get-live-status'];

  test('every live channel has a handler and a preload method that invokes it', () => {
    for (const c of ipcChannels) {
      assert.ok(handlers.has(c), `${c} has no ipcMain.handle`);
      assert.match(preloadSrc, new RegExp(`ipcRenderer\\.invoke\\('${c}'`), `${c} is not behind a preload method`);
    }
  });

  test('hotkey:get-live-status is also on the allowlist, like hotkey:get-status', () => {
    assert.ok(allowlist.has('hotkey:get-live-status'));
    assert.ok(allowlist.has('hotkey:get-status'));
  });

  test('the pushes main sends are the ones preload listens for, and presses are acknowledged', () => {
    assert.strictEqual(CHANNELS.TOGGLE, 'live-shortcut-toggle');
    assert.match(preloadSrc, /onLiveShortcutToggle[\s\S]*?ipcRenderer\.on\('live-shortcut-toggle'[\s\S]*?capture:toggle-received/);
  });

  test('the live panel: its page can reach its own channels only, and main pushes what it listens for', () => {
    const main = read('app/main/live-panel-window.js');
    assert.deepStrictEqual([...new Set(matchAll(panelPreloadSrc, /'(live-panel[^']*)'/g))].sort(),
      ['live-panel:action', 'live-panel:get-state', 'live-panel:level', 'live-panel:state']);
    for (const c of ['live-panel:state', 'live-panel:level']) assert.ok(main.includes(`send('${c}'`), c);
  });

  test('the live stop push: main sends live-shortcut-stop, preload listens for exactly that channel', () => {
    assert.strictEqual(CHANNELS.STOP, 'live-shortcut-stop');
    assert.match(preloadSrc, /onLiveShortcutStop[\s\S]*?ipcRenderer\.on\('live-shortcut-stop'/);
  });
});
