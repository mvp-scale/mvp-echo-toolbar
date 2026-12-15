/**
 * The model picker, v2: ONE line per model (SettingsPanel + ModelRow +
 * model-catalog-view) against a fake `window.electron.model`.
 *
 * A click is the whole interaction: pick the row, fetching its files first when
 * they are missing, and switch only when they are ready. No buttons, tags or prose
 * on a row; the facts about a model go to the app log.
 */
import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert';
import { fakeWindow, mount, settle } from '../testkit/ui-harness.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { MB, row, deferred, fakeModelBridge } from './model-picker-fixtures.mjs';

const require = createRequire(import.meta.url);

fakeWindow({ api: {} });
const { default: SettingsPanel } = await import('../app/renderer/app/components/SettingsPanel.tsx');
const view = await import('../app/renderer/app/model-catalog-view.ts');
const { NO_REPLY_MESSAGE } = await import('../app/renderer/app/ipc-deadlines.ts');

const mounted = [];
const quiet = { log: console.log, warn: console.warn, error: console.error, info: console.info };
afterEach(() => {
  while (mounted.length) mounted.pop().unmount();
  Object.assign(console, quiet);
});

function clock(t) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  console.log = console.warn = console.error = console.info = () => {};
}
const advance = async (t, ms) => { await settle(); t.mock.timers.tick(ms); await settle(); };

/**
 * The fake engine: switching marks the row selected, as main's catalog would;
 * a default install marks the row installed.
 */
async function render({ entries, handlers = {}, ipc = {}, props = {}, bridge } = {}) {
  // Fresh rows per test: the fake engine mutates them.
  const made = bridge === undefined ? fakeModelBridge((entries ?? []).map((e) => ({ ...e })), {
    install: (id) => { const e = made.entries.find((x) => x.id === id); if (e) e.state = 'installed'; return { success: true, data: { state: 'installed' } }; },
    ...handlers,
  }) : bridge;
  const page = fakeWindow({
    ipc: {
      'engine:switch-model': (id) => { for (const e of made?.entries ?? []) e.selected = e.id === id; return { success: true }; },
      ...ipc,
    },
  });
  if (made) page.window.electron.model = made;
  page.window.confirm = () => { throw new Error('window.confirm must not be used'); };
  const ui = mount(SettingsPanel, props);
  mounted.push(ui);
  await settle();
  return { ui, page, bridge: made };
}

const rowNode = (ui, id) => ui.one((n) => n.props?.['data-model-id'] === id, `row ${id}`);
const hasRow = (ui, id) => ui.all((n) => n.props?.['data-model-id'] === id).length > 0;
const rowText = (ui, id) => ui.text(rowNode(ui, id));
const rowButtons = (ui, id) => ui.all((n) => n.tag === 'button', rowNode(ui, id));
const pick = (ui, id) => ui.click(rowNode(ui, id));
const isSelected = (ui, id) => rowNode(ui, id).props['aria-checked'] === true;
/** The right-hand status of a row: its text and whether it is red. */
const status = (ui, id) => {
  const [s] = ui.all((n) => n.tag === 'span' && String(n.props.className).includes('max-w-[55%]'), rowNode(ui, id));
  return s ? { text: ui.text(s), red: String(s.props.className).includes('text-red-500') } : null;
};
const bar = (ui, id) => ui.all((n) => n.props?.role === 'progressbar', rowNode(ui, id))[0]?.props['aria-valuenow'] ?? null;
const logged = (page) => page.asked('debug:renderer-log').map(([line]) => line);
const menuOf = (ui, id) => ui.all((n) => n.props?.role === 'menu', rowNode(ui, id))[0];
const openMenu = async (ui, id) => ui.click(ui.all((n) => n.tag === 'button' && n.props['aria-label'] === 'More', rowNode(ui, id))[0]);
const menuItem = (ui, id, label) => ui.all((n) => n.props?.role === 'menuitem' && ui.text(n) === label, rowNode(ui, id))[0];

const CUR = row('cur', { label: 'Current One', short: 'Cur', state: 'installed', selected: true });
const GPU = row('gpu', { label: 'GPU One', group: 'webgpu', variant: 'fp16' });

describe('picker: one line per model', () => {
  test('three groups in order, each model under its own group, named `short || label`', async (t) => {
    clock(t);
    const { ui } = await render({ entries: [
      row('cpu-a', { short: 'Compact A' }), row('gpu-a', { group: 'webgpu' }), row('srv-a', { group: 'server', state: 'available', label: 'Server A' }),
    ] });
    const text = ui.text();
    const at = (s) => { const i = text.indexOf(s); assert.ok(i >= 0, `${s} in ${text}`); return i; };
    assert.ok(at('CPU') < at('Compact A'));
    assert.ok(at('Compact A') < at('GPU (WebGPU)'));
    assert.ok(at('GPU (WebGPU)') < at('Model gpu-a'), 'no short: the label');
    assert.ok(at('Model gpu-a') < at('Server'));
    assert.ok(at('Server A') < at('Server URL'));
    assert.doesNotMatch(text, /Model cpu-a/, 'the long label is not shown when there is a short name');
  });

  test('a row is a name and one status: no buttons, tags or prose, nothing about publisher, licence, requirements, source', async (t) => {
    clock(t);
    const { ui } = await render({ entries: [
      CUR,
      row('exp', { status: 'experimental', statusReason: 'Experimental: not yet tested in this app.', source: 'mirror', measured: { wer: 4 } }),
      row('mid', { state: 'installed' }),
    ] });
    // The only button anywhere in the model rows is the hover menu's, and only on the downloaded non-selected row.
    const inRows = ui.all((n) => n.tag === 'button', ui.one((n) => n.props?.role === 'radiogroup', 'picker'));
    assert.deepStrictEqual(inRows.map((b) => b.props['aria-label']), ['More']);
    for (const id of ['cur', 'exp']) assert.deepStrictEqual(rowButtons(ui, id), [], id);
    assert.strictEqual(rowText(ui, 'exp'), 'Model exp0.21 GB');
    const pickerText = ui.text(ui.one((n) => n.props?.role === 'radiogroup', 'picker'));
    assert.doesNotMatch(pickerText, /Install|Verify|Experimental|Acme|CC-BY|sherpa|Downloads from|Measured|Selected|Not installed|Use\b|licence/i);
  });

  test('the status on the right: size, "built in", dash when the size is unknown, nothing for a server model', async (t) => {
    clock(t);
    const { ui } = await render({ entries: [
      row('big', { sizes: { downloadBytes: 1280 * MB, diskBytes: 1280 * MB } }),
      row('small', { sizes: { downloadBytes: 17 * MB, diskBytes: 17 * MB } }),
      row('none', { sizes: null }),
      row('bundled', { bundled: true, state: 'installed', selected: true, sizes: { downloadBytes: 0, diskBytes: 0 } }),
      row('srv', { group: 'server', state: 'available' }),
    ] });
    assert.strictEqual(status(ui, 'big').text, '1.25 GB');
    assert.strictEqual(status(ui, 'small').text, '17 MB');
    assert.strictEqual(status(ui, 'none').text, '—');
    assert.strictEqual(status(ui, 'bundled').text, 'built in');
    assert.strictEqual(status(ui, 'srv'), null);
  });

  test('the selected row is the checked one; the others are not', async (t) => {
    clock(t);
    const { ui } = await render({ entries: [CUR, row('other', { state: 'installed' })] });
    assert.strictEqual(isSelected(ui, 'cur'), true);
    assert.strictEqual(isSelected(ui, 'other'), false);
  });

  test('without the model bridge the panel says so; a failing or silent catalog says why', async (t) => {
    clock(t);
    const none = await render({ bridge: null });
    assert.match(none.ui.text(), /The model list is not available in this build/);
    none.ui.unmount();

    const failing = fakeModelBridge([]);
    failing.catalog = async () => ({ success: false, error: 'registry unreadable' });
    const failed = await render({ bridge: failing });
    assert.match(failed.ui.text(), /registry unreadable/);
    failed.ui.unmount();

    const silent = fakeModelBridge([]);
    silent.catalog = () => new Promise(() => {});
    const { ui } = await render({ bridge: silent });
    await advance(t, 30_000);
    assert.ok(ui.text().includes(NO_REPLY_MESSAGE), ui.text());
  });

  test('a catalog-changed push refetches; leaving removes both listeners', async (t) => {
    clock(t);
    const { ui, bridge } = await render({ entries: [CUR] });
    assert.strictEqual(bridge.asked('catalog').length, 1);
    bridge.entries.push(row('late', { state: 'installed' }));
    await bridge.emitChanged();
    await settle();
    assert.ok(hasRow(ui, 'late'));
    assert.strictEqual(bridge.listenerCount(), 2);
    ui.unmount();
    assert.strictEqual(bridge.listenerCount(), 0);
  });
});

describe('picker: click on a downloaded model', () => {
  test('selects it: one switch call, no install', async (t) => {
    clock(t);
    const { ui, page, bridge } = await render({ entries: [CUR, row('other', { state: 'installed' })] });
    await pick(ui, 'other');
    assert.deepStrictEqual(page.asked('engine:switch-model'), [['other']]);
    assert.deepStrictEqual(bridge.asked('install'), []);
    assert.strictEqual(isSelected(ui, 'other'), true);
    assert.strictEqual(isSelected(ui, 'cur'), false);
  });

  test('a rejected switch is one red line and the old model stays selected', async (t) => {
    clock(t);
    const { ui } = await render({
      entries: [CUR, row('other', { state: 'installed' })],
      ipc: { 'engine:switch-model': () => ({ success: false, error: 'Model file is damaged' }) },
    });
    await pick(ui, 'other');
    assert.deepStrictEqual(status(ui, 'other'), { text: 'model file is damaged', red: true });
    assert.strictEqual(isSelected(ui, 'cur'), true);
    assert.strictEqual(isSelected(ui, 'other'), false);
  });

  test('a switch main never answers says so on the row', async (t) => {
    clock(t);
    const { ui } = await render({ entries: [CUR, row('other', { state: 'installed' })], ipc: { 'engine:switch-model': () => new Promise(() => {}) } });
    const clicked = pick(ui, 'other');
    await advance(t, 180_000);
    await clicked;
    assert.ok(status(ui, 'other').red);
    const full = ui.all((n) => n.tag === 'span' && n.props.title === NO_REPLY_MESSAGE, rowNode(ui, 'other'));
    assert.strictEqual(full.length, 1, 'the full message is the row\'s title');
  });

  test('clicking the selected model does nothing; a failed load on it retries on click', async (t) => {
    clock(t);
    const { ui, page } = await render({ entries: [CUR] });
    await pick(ui, 'cur');
    assert.deepStrictEqual(page.asked('engine:switch-model'), []);
    await ui.update({ engineState: { engine: 'local', modelId: 'cur', status: 'failed' } });
    assert.deepStrictEqual(status(ui, 'cur'), { text: 'failed to load', red: true });
    await pick(ui, 'cur');
    assert.strictEqual(page.asked('engine:switch-model').length, 1);
  });

  test('the engine record shows loading and download progress on the selected row only', async (t) => {
    clock(t);
    const { ui } = await render({ entries: [CUR, row('other', { state: 'installed' })], props: { engineState: { engine: 'local', modelId: 'cur', status: 'loading' } } });
    assert.strictEqual(status(ui, 'cur').text, 'loading…');
    assert.notStrictEqual(status(ui, 'other').text, 'loading…');
    await ui.update({ engineState: { engine: 'local', modelId: 'cur', status: 'downloading', progress: { pct: 33 } } });
    assert.strictEqual(status(ui, 'cur').text, '33%');
  });
});

describe('picker: click on a model that is not downloaded', () => {
  const MISSING = () => row('miss', { variant: 'int8' });

  test('downloads it with its variant, shows progress in the row, and switches only when ready; the current model keeps working meanwhile', async (t) => {
    clock(t);
    const done = deferred();
    const { ui, page, bridge } = await render({
      entries: [CUR, MISSING()],
      handlers: { install: async (id) => { await done.promise; bridge.entries.find((e) => e.id === id).state = 'installed'; return { success: true, data: { state: 'installed' } }; } },
    });
    const clicked = pick(ui, 'miss');
    await settle();
    assert.deepStrictEqual(bridge.asked('install'), [['miss', 'int8']]);
    assert.deepStrictEqual(page.asked('engine:switch-model'), [], 'no switch before the files are in place');
    assert.strictEqual(isSelected(ui, 'cur'), true, 'the current model keeps working');
    assert.strictEqual(isSelected(ui, 'miss'), false);

    bridge.emitProgress({ modelId: 'miss', pct: 47 });
    await settle();
    assert.deepStrictEqual(status(ui, 'miss'), { text: '47%', red: false });
    assert.strictEqual(bar(ui, 'miss'), 47, 'a thin bar in the row');

    done.resolve();
    await clicked;
    await settle();
    assert.deepStrictEqual(page.asked('engine:switch-model'), [['miss']]);
    assert.strictEqual(isSelected(ui, 'miss'), true);
    assert.strictEqual(bar(ui, 'miss'), null, 'the bar goes away');
  });

  test('when main only acknowledges the download, the catalog says when to switch', async (t) => {
    clock(t);
    const { ui, page, bridge } = await render({
      entries: [CUR, MISSING()],
      handlers: { install: async (id) => { bridge.entries.find((e) => e.id === id).state = 'downloading'; return { success: true, data: { state: 'installing' } }; } },
    });
    await pick(ui, 'miss');
    await bridge.emitChanged();
    await settle();
    assert.deepStrictEqual(page.asked('engine:switch-model'), [], 'still downloading');

    bridge.entries.find((e) => e.id === 'miss').state = 'installed';
    await bridge.emitChanged();
    await settle();
    assert.deepStrictEqual(page.asked('engine:switch-model'), [['miss']]);
    assert.strictEqual(isSelected(ui, 'miss'), true);
  });

  test('S4: a click on another (downloaded) model while this one downloads cancels the switch to it', async (t) => {
    clock(t);
    const done = deferred();
    const { ui, page, bridge } = await render({
      entries: [CUR, MISSING(), row('ready', { state: 'installed' })],
      handlers: { install: async (id) => { await done.promise; bridge.entries.find((e) => e.id === id).state = 'installed'; return { success: true, data: { state: 'installed' } }; } },
    });
    const first = pick(ui, 'miss');
    await settle();
    await pick(ui, 'ready');
    assert.deepStrictEqual(page.asked('engine:switch-model'), [['ready']]);

    done.resolve();
    await first;
    await settle();
    assert.deepStrictEqual(page.asked('engine:switch-model'), [['ready']], 'the earlier download never switches');
    assert.strictEqual(isSelected(ui, 'ready'), true);
    assert.strictEqual(isSelected(ui, 'miss'), false);
    assert.strictEqual(status(ui, 'miss').text, '0.21 GB', 'it still finished downloading');
  });

  test('S4: a click on a second missing model while the first downloads: only the later one switches', async (t) => {
    clock(t);
    const gates = { a: deferred(), b: deferred() };
    const { ui, page, bridge } = await render({
      entries: [CUR, row('a'), row('b')],
      handlers: { install: async (id) => { await gates[id].promise; bridge.entries.find((e) => e.id === id).state = 'installed'; return { success: true, data: { state: 'installed' } }; } },
    });
    const a = pick(ui, 'a');
    await settle();
    const b = pick(ui, 'b');
    await settle();
    gates.a.resolve();
    await a;
    await settle();
    assert.deepStrictEqual(page.asked('engine:switch-model'), [], 'a finished but was cancelled');
    gates.b.resolve();
    await b;
    await settle();
    assert.deepStrictEqual(page.asked('engine:switch-model'), [['b']]);
  });

  test('S4 with only an acknowledgement: a later click still cancels the earlier switch', async (t) => {
    clock(t);
    const { ui, page, bridge } = await render({
      entries: [CUR, MISSING(), row('ready', { state: 'installed' })],
      handlers: { install: async (id) => { bridge.entries.find((e) => e.id === id).state = 'downloading'; return { success: true, data: { state: 'installing' } }; } },
    });
    await pick(ui, 'miss');
    await pick(ui, 'ready');
    bridge.entries.find((e) => e.id === 'miss').state = 'installed';
    await bridge.emitChanged();
    await settle();
    assert.deepStrictEqual(page.asked('engine:switch-model'), [['ready']]);
  });

  test('a failure is one red line in the row, never switches, keeps the current model; clicking again retries', async (t) => {
    clock(t);
    let fail = true;
    const { ui, page, bridge } = await render({
      entries: [CUR, MISSING()],
      handlers: { install: async (id) => {
        if (fail) return { success: false, error: 'Network error: connection reset' };
        bridge.entries.find((e) => e.id === id).state = 'installed';
        return { success: true, data: { state: 'installed' } };
      } },
    });
    await pick(ui, 'miss');
    assert.deepStrictEqual(status(ui, 'miss'), { text: 'network error: connection res…', red: true });
    assert.deepStrictEqual(page.asked('engine:switch-model'), []);
    assert.strictEqual(isSelected(ui, 'cur'), true);
    assert.deepStrictEqual(rowButtons(ui, 'miss'), [], 'no Retry button: the click is the retry');

    fail = false;
    await pick(ui, 'miss');
    assert.strictEqual(bridge.asked('install').length, 2);
    assert.deepStrictEqual(page.asked('engine:switch-model'), [['miss']]);
    assert.strictEqual(isSelected(ui, 'miss'), true);
    assert.strictEqual(status(ui, 'miss').red, false, 'the red line is gone');
  });

  test('a cancelled download is not shown as an error', async (t) => {
    clock(t);
    const { ui } = await render({
      entries: [CUR, MISSING()],
      handlers: { install: async () => ({ success: false, error: 'cancelled', code: 'CANCELLED' }) },
    });
    await pick(ui, 'miss');
    assert.strictEqual(status(ui, 'miss').red, false);
  });

  test('a second click on a row that is already downloading starts no second download', async (t) => {
    clock(t);
    const done = deferred();
    const { ui, bridge } = await render({
      entries: [CUR, MISSING()],
      handlers: { install: async () => { await done.promise; return { success: false, error: 'stopped', code: 'CANCELLED' }; } },
    });
    const first = pick(ui, 'miss');
    await settle();
    await pick(ui, 'miss');
    assert.strictEqual(bridge.asked('install').length, 1);
    done.resolve();
    await first;
  });

  test('an experimental model downloads on the click: no confirm, no tag', async (t) => {
    clock(t);
    const { ui, bridge } = await render({ entries: [CUR, row('exp', { status: 'experimental', statusReason: 'Experimental: not yet tested.' })] });
    await pick(ui, 'exp');
    assert.deepStrictEqual(bridge.asked('install'), [['exp', 'int8']]);
    assert.ok(ui.all((n) => n.props?.role === 'alertdialog').length === 0);
    assert.doesNotMatch(ui.text(), /Experimental/);
  });
});

describe('picker: a model that cannot run here', () => {
  const REASON = 'Needs a sherpa-onnx release newer than v2.0.4. Cohere support is merged upstream but not yet released.';

  for (const [what, over, shown] of [
    ['registry status unavailable', { status: 'unavailable', statusReason: REASON }, 'needs a sherpa-onnx release n…'],
    ['a hand-written shortReason wins over the clipped statusReason', { status: 'unavailable', statusReason: REASON, shortReason: 'needs a newer runtime' }, 'needs a newer runtime'],
    ['runtime missing', { loaderAvailable: false, statusReason: 'Needs a newer runtime. More words follow.' }, 'needs a newer runtime'],
    ['not published yet', { source: 'none' }, 'not published yet'],
  ]) {
    test(`${what}: a normal row with the reason in red, and a click changes nothing`, async (t) => {
      clock(t);
      const { ui, page, bridge } = await render({ entries: [CUR, row('x', over)] });
      assert.deepStrictEqual(status(ui, 'x'), { text: shown, red: true });
      assert.deepStrictEqual(rowButtons(ui, 'x'), []);
      await pick(ui, 'x');
      assert.deepStrictEqual(bridge.asked('install'), []);
      assert.deepStrictEqual(page.asked('engine:switch-model'), []);
      assert.strictEqual(isSelected(ui, 'cur'), true);
      assert.deepStrictEqual(status(ui, 'x'), { text: shown, red: true });
    });
  }

  test('an installed copy of a model with no published download is still selectable', async (t) => {
    clock(t);
    const { ui, page } = await render({ entries: [CUR, row('kept', { source: 'none', state: 'installed' })] });
    await pick(ui, 'kept');
    assert.deepStrictEqual(page.asked('engine:switch-model'), [['kept']]);
  });

  test('there is no "Not available" list: every row is in its group', async (t) => {
    clock(t);
    const { ui } = await render({ entries: [CUR, row('x', { status: 'unavailable', statusReason: 'No build.' }), row('y', { group: 'webgpu', status: 'unavailable' })] });
    assert.doesNotMatch(ui.text(), /Not available in this version/);
    assert.ok(hasRow(ui, 'x') && hasRow(ui, 'y'));
  });
});

describe('picker: the hover menu', () => {
  const ENTRIES = () => [
    CUR,
    row('down', { state: 'installed' }),
    row('absent'),
    row('built', { bundled: true, state: 'installed' }),
    row('srv', { group: 'server', state: 'available' }),
    row('busy', { state: 'downloading', progress: { pct: 10 } }),
  ];

  test('only a downloaded, non-selected, non-bundled row has it, and it is hidden until hover', async (t) => {
    clock(t);
    const { ui } = await render({ entries: ENTRIES() });
    for (const id of ['cur', 'absent', 'built', 'srv', 'busy']) assert.deepStrictEqual(rowButtons(ui, id), [], id);
    const [more] = rowButtons(ui, 'down');
    assert.strictEqual(more.props['aria-label'], 'More');
    assert.match(more.props.className, /opacity-0 group-hover:opacity-100/);
    assert.strictEqual(menuOf(ui, 'down'), undefined, 'closed by default');
    assert.match(rowNode(ui, 'down').props.className, /\bgroup\b/);
  });

  test('it opens with Re-download and Remove, and the row is not selected by opening it', async (t) => {
    clock(t);
    const { ui, page } = await render({ entries: ENTRIES() });
    await openMenu(ui, 'down');
    assert.deepStrictEqual(ui.all((n) => n.props?.role === 'menuitem', menuOf(ui, 'down')).map((n) => ui.text(n)), ['Re-download', 'Remove']);
    assert.deepStrictEqual(page.asked('engine:switch-model'), []);
    rowNode(ui, 'down').props.onMouseLeave();
    await settle();
    assert.strictEqual(menuOf(ui, 'down'), undefined, 'closes when the pointer leaves');
  });

  test('Remove removes it; a refusal shows as one red line', async (t) => {
    clock(t);
    const refuse = await render({ entries: ENTRIES(), handlers: { remove: async () => ({ success: false, error: 'Switch first: it is in use' }) } });
    await openMenu(refuse.ui, 'down');
    await refuse.ui.click(menuItem(refuse.ui, 'down', 'Remove'));
    assert.deepStrictEqual(refuse.bridge.asked('remove'), [['down', 'int8']]);
    assert.strictEqual(status(refuse.ui, 'down').red, true);
    refuse.ui.unmount();

    const { ui, bridge } = await render({ entries: ENTRIES() });
    await openMenu(ui, 'down');
    await ui.click(menuItem(ui, 'down', 'Remove'));
    assert.deepStrictEqual(bridge.asked('remove'), [['down', 'int8']]);
    assert.strictEqual(menuOf(ui, 'down'), undefined);
    assert.deepStrictEqual(bridge.asked('install'), []);
  });

  test('Re-download is one install with {force:true}: no remove, and it never switches to it', async (t) => {
    clock(t);
    const { ui, page, bridge } = await render({
      entries: ENTRIES(),
      handlers: {
        install: async (id) => { bridge.entries.find((e) => e.id === id).state = 'installed'; return { success: true, data: { state: 'installed' } }; },
      },
    });
    await openMenu(ui, 'down');
    await ui.click(menuItem(ui, 'down', 'Re-download'));
    await settle();
    assert.deepStrictEqual(bridge.asked('install').map(([id, , opts]) => [id, opts]), [['down', { force: true }]]);
    assert.deepStrictEqual(bridge.asked('remove'), [], 'the working copy is never removed first');
    assert.deepStrictEqual(page.asked('engine:switch-model'), []);
    assert.strictEqual(isSelected(ui, 'cur'), true);
  });

  test('a failed forced install shows its reason on the row', async (t) => {
    clock(t);
    const { ui } = await render({ entries: ENTRIES(), handlers: { install: async () => ({ success: false, error: 'disk full' }) } });
    await openMenu(ui, 'down');
    await ui.click(menuItem(ui, 'down', 'Re-download'));
    await settle();
    assert.strictEqual(status(ui, 'down').text, 'disk full');
  });
});

describe('picker: details go to the log, not the list', () => {
  test('selecting a row writes its details to the debug log and none to the row', async (t) => {
    clock(t);
    const { ui, page } = await render({ entries: [
      CUR,
      row('other', {
        label: 'Other', short: 'Oth', state: 'installed', source: 'mirror', version: '2.1',
        details: { path: '/models/other', installedAt: '2026-12-01T10:00:00Z' },
      }),
    ] });
    await pick(ui, 'other');
    const lines = logged(page);
    assert.ok(lines.some((l) => l.startsWith('Model selected: Oth (other/int8, cpu)')), lines.join('\n'));
    for (const want of ['source: GitHub mirror', 'size on disk: 220.0 MB', 'version: 2.1', 'licence: CC-BY-4.0', 'requirements: Runs in the bundled sherpa-onnx CPU engine',
      'path: /models/other', 'installedAt: 2026-12-01T10:00:00Z']) {
      assert.ok(lines.some((l) => l.includes(want)), `${want} in ${lines.join('\n')}`);
    }
    assert.strictEqual(rowText(ui, 'other'), 'Oth0.21 GB');
  });

  test('a finished download logs "installed" with the same details', async (t) => {
    clock(t);
    const { ui, page } = await render({ entries: [CUR, row('miss', { short: 'Miss', source: 'huggingface' })] });
    await pick(ui, 'miss');
    const lines = logged(page);
    assert.ok(lines.some((l) => l.startsWith('Model installed: Miss (miss/int8, cpu)')), lines.join('\n'));
    assert.ok(lines.some((l) => l.includes('source: Hugging Face (pinned revision)')));
    assert.ok(lines.some((l) => l.startsWith('Model selected: Miss')), 'then it is selected');
  });

  test('a failed switch logs no details', async (t) => {
    clock(t);
    const { ui, page } = await render({
      entries: [CUR, row('other', { state: 'installed' })],
      ipc: { 'engine:switch-model': () => ({ success: false, error: 'no' }) },
    });
    await pick(ui, 'other');
    assert.deepStrictEqual(logged(page), []);
  });
});

describe('picker: server group and endpoint fields', () => {
  const serverRow = (ui) => rowNode(ui, 'server-url');

  test('the Server URL row opens and closes the endpoint fields', async (t) => {
    clock(t);
    const { ui } = await render({ entries: [CUR] });
    assert.strictEqual(ui.all((n) => n.tag === 'input').length, 0);
    await ui.click(serverRow(ui));
    assert.strictEqual(ui.all((n) => n.tag === 'input').length, 2);
    await ui.click(serverRow(ui));
    assert.strictEqual(ui.all((n) => n.tag === 'input').length, 0);
  });

  test('a server model is one click: it opens the fields and switches; an unreachable one says so', async (t) => {
    clock(t);
    const { ui, page } = await render({ entries: [CUR, row('srv', { group: 'server', state: 'available' }), row('gone', { group: 'server', state: 'available', reachable: false })] });
    assert.deepStrictEqual(status(ui, 'gone'), { text: 'server not reachable', red: true });
    await pick(ui, 'srv');
    assert.deepStrictEqual(page.asked('engine:switch-model'), [['srv']]);
    assert.strictEqual(ui.all((n) => n.tag === 'input').length, 2, 'the address fields are open');
  });

  test('Test Connection refreshes the catalog so a new server list appears', async (t) => {
    clock(t);
    const { ui, bridge } = await render({
      entries: [CUR],
      ipc: { 'cloud:configure': () => ({ success: true }), 'cloud:test-connection': () => ({ success: true }) },
    });
    await ui.click(serverRow(ui));
    await ui.type(ui.input((p) => String(p.placeholder).startsWith('http')), 'http://10.0.0.5:9000/v1');
    bridge.entries.push(row('srv-new', { group: 'server', label: 'Fresh Server Model', state: 'available' }));
    await ui.click(ui.button('Test Connection'));
    await settle();
    assert.ok(ui.text().includes('Fresh Server Model'));
  });
});

describe('model catalog view: pure logic', () => {
  test('normalizeCatalog accepts an array or a wrapped list, drops rows without an id, reads short and details', () => {
    assert.strictEqual(view.normalizeCatalog([{ id: 'a' }, { nope: 1 }, null]).length, 1);
    assert.strictEqual(view.normalizeCatalog({ models: [{ id: 'a' }] }).length, 1);
    const [e] = view.normalizeCatalog([{ id: 'a', label: 'Long Label', short: 'Short', details: { path: '/x', n: 3, empty: '', nested: {} } }]);
    assert.strictEqual(view.displayName(e), 'Short');
    assert.deepStrictEqual(e.details, { path: '/x', n: '3' });
    assert.strictEqual(view.displayName(view.normalizeCatalog([{ id: 'b', label: 'Only Label' }])[0]), 'Only Label');
    assert.strictEqual(view.displayName(view.normalizeCatalog([{ id: 'c' }])[0]), 'c');
  });

  test('older group spellings (local, remote) still land in the right group', () => {
    const [a, b] = view.normalizeCatalog({ models: [{ id: 'x', group: 'local' }, { id: 'y', group: 'remote' }] });
    assert.strictEqual(a.group, 'cpu');
    assert.strictEqual(b.group, 'server');
  });

  test('shortReason: first sentence, no "Experimental:", lower-cased, clipped, with a fallback', () => {
    assert.strictEqual(view.shortReason('Needs a newer runtime. And more.'), 'needs a newer runtime');
    assert.strictEqual(view.shortReason('Experimental: not yet tested in this app.'), 'not yet tested in this app');
    assert.strictEqual(view.shortReason('x'.repeat(80)).length, 30);
    assert.ok(view.shortReason('x'.repeat(80)).endsWith('…'));
    assert.strictEqual(view.shortReason(null), 'unavailable');
    assert.strictEqual(view.shortReason('', 'failed'), 'failed');
  });

  test('sizeLabel: GB with two decimals from 100 MB, whole MB below', () => {
    assert.strictEqual(view.sizeLabel(17 * MB), '17 MB');
    assert.strictEqual(view.sizeLabel(164 * MB), '0.16 GB');
    assert.strictEqual(view.sizeLabel(1280 * MB), '1.25 GB');
  });

  test('sizes of zero are not shown, a retired row with nothing on disk cannot run, an unreachable server says so', () => {
    const [a] = view.normalizeCatalog([{ id: 'a', group: 'local', sizes: { downloadBytes: 0, diskBytes: 0 } }]);
    assert.strictEqual(a.downloadBytes, null);
    assert.strictEqual(a.diskBytes, null);
    const [gone] = view.normalizeCatalog([{ id: 'r', group: 'local', status: 'retired', state: 'not-installed' }]);
    const [kept] = view.normalizeCatalog([{ id: 'r', group: 'local', status: 'retired', state: 'installed' }]);
    assert.ok(view.blockedReason(gone));
    assert.strictEqual(view.blockedReason(kept), null);
    const [srv] = view.normalizeCatalog([{ id: 's', group: 'remote', reachable: false, selected: true }]);
    assert.strictEqual(srv.error, 'Server not reachable');
    assert.strictEqual(view.blockedReason(srv), null);
  });

  test('rowStatus priority: blocked, then a failure, then progress, then the plain size', () => {
    const e = (over) => view.normalizeCatalog([row('p', over)])[0];
    assert.strictEqual(view.rowStatus(e({ status: 'unavailable', statusReason: 'No.' }), { error: 'boom' }).text, 'no');
    assert.strictEqual(view.rowStatus(e({}), { error: 'Boom happened' }).text, 'boom happened');
    assert.strictEqual(view.rowStatus(e({ state: 'downloading', progress: { pct: 12.4 } }), {}).text, '12%');
    assert.strictEqual(view.rowStatus(e({ state: 'queued' }), {}).text, 'queued');
    assert.strictEqual(view.rowStatus(e({ state: 'failed' }), {}).tone, 'error');
    assert.strictEqual(view.rowStatus(e({ state: 'installed' }), {}).text, '0.21 GB');
  });

  test('canManage and needsDownload', () => {
    const e = (over) => view.normalizeCatalog([row('p', over)])[0];
    assert.strictEqual(view.canManage(e({ state: 'installed' })), true);
    assert.strictEqual(view.canManage(e({ state: 'installed', selected: true })), false);
    assert.strictEqual(view.canManage(e({ state: 'installed', bundled: true })), false);
    assert.strictEqual(view.canManage(e({})), false);
    assert.strictEqual(view.needsDownload(e({ state: 'damaged' })), true);
    assert.strictEqual(view.needsDownload(e({ state: 'installed' })), false);
    assert.strictEqual(view.needsDownload(e({ group: 'server', state: 'available' })), false);
  });

  test('detailLogLines lists only what the catalog carried', () => {
    const [bare] = view.normalizeCatalog([{ id: 'a', group: 'local' }]);
    assert.deepStrictEqual(view.detailLogLines(bare, 'selected'), ['Model selected: a (a, cpu)']);
  });

  test('reply helpers read both the flat and the wrapped shapes', () => {
    assert.strictEqual(view.installSucceeded({ success: true, data: { state: 'installed' } }), true);
    assert.strictEqual(view.installSucceeded({ success: true, data: { success: false } }), false);
    assert.strictEqual(view.installSucceeded({ success: true, data: { state: 'installing' } }), false);
    assert.strictEqual(view.installAcknowledged({ success: true, data: { state: 'queued' } }), true);
    assert.strictEqual(view.replyError({ error: 'flat' }, 'x'), 'flat');
    assert.strictEqual(view.replyError({ data: { error: 'inner' } }, 'x'), 'inner');
    assert.strictEqual(view.replyError({}, 'fallback'), 'fallback');
    assert.strictEqual(view.replyCancelled({ code: 'CANCELLED' }), true);
    assert.strictEqual(view.replyCancelled({ data: { cancelled: true } }), true);
  });
});

describe('picker: reads what main really sends', () => {
  test('the shipped catalog (real model-ipc, real registry): one line per model, no buttons, blocked rows red, nothing clickable does harm', async (t) => {
    clock(t);
    const { installElectronStub, silenceLogger } = require('../testkit/electron-stub');
    installElectronStub();
    silenceLogger();
    const { createModelIpc } = require('../app/main/model-ipc');
    const registry = require('../app/stt/model-registry');
    const rows = registry.list();
    const bundled = rows.find((r) => r.bundled);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mvp-picker-'));
    const api = createModelIpc({
      root, registry,
      engine: {
        state: { engine: bundled.engine, modelId: bundled.id },
        remoteAdapter: { listModels: async () => [{ id: 'srv-real-shape', label: 'Server Real Shape' }] },
      },
      fetchImpl: () => { throw new Error('no network in this test'); },
    });
    const reply = await api.catalog();
    const bridge = fakeModelBridge([]);
    bridge.catalog = async () => ({ success: true, data: JSON.parse(JSON.stringify(reply)) });
    const { ui } = await render({ bridge });

    for (const r of rows) assert.ok(hasRow(ui, r.id), `${r.id} is listed`);
    assert.ok(hasRow(ui, 'srv-real-shape'));
    const inRows = ui.all((n) => n.tag === 'button', ui.one((n) => n.props?.role === 'radiogroup', 'picker'));
    assert.deepStrictEqual(inRows, [], 'no buttons: a fresh install has nothing downloaded, so no menu either');
    assert.strictEqual(status(ui, bundled.id).text, 'built in');
    assert.ok(isSelected(ui, bundled.id));
    assert.doesNotMatch(ui.text(), /Install|Verify|Experimental|Not available in this version|0\.0 MB/);
    for (const r of rows.filter((x) => x.status === 'unavailable')) {
      assert.strictEqual(status(ui, r.id).red, true, `${r.id}: reason in red`);
      assert.ok(status(ui, r.id).text.length <= 30, r.id);
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
});
