/**
 * The model picker, v2: ONE line per model (SettingsPanel + ModelRow +
 * model-catalog-view) against a fake `window.electron.model`.
 *
 * The picker is a PURE VIEW of main's selection controller: a click is exactly one
 * `model:select`; the radio is filled for `active.modelId` only; a row's phase,
 * percent or red reason is its job from the `model:selection` push. No buttons,
 * tags or prose on a row; the facts about a model go to the app log.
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
 * The fake main: `select` just answers; the test plays main's `model:selection`
 * pushes with `bridge.push(...)`. A default install marks the row installed.
 */
async function render({ entries, handlers = {}, ipc = {}, props = {}, bridge } = {}) {
  // Fresh rows per test.
  const made = bridge === undefined ? fakeModelBridge((entries ?? []).map((e) => ({ ...e })), {
    install: (id) => { const e = made.entries.find((x) => x.id === id); if (e) e.state = 'installed'; return { success: true, data: { state: 'installed' } }; },
    ...handlers,
  }) : bridge;
  const page = fakeWindow({ ipc: { ...ipc } });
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
/** The radio dot is filled: only main's active model. */
const isSelected = (ui, id) => rowNode(ui, id).props['aria-checked'] === true;
/** The dot wears the pending ring: main is working on this row. */
const isPending = (ui, id) => rowNode(ui, id).props['data-pending'] === 'true';
const ACTIVE = (modelId, engine = 'cpu') => ({ modelId, engine });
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

  test('radio = main\'s active model only: the catalog\'s choice until main pushes, then the push, never a pending row', async (t) => {
    clock(t);
    const { ui, bridge } = await render({ entries: [CUR, row('other', { state: 'installed' }), row('third')] });
    assert.strictEqual(isSelected(ui, 'cur'), true, 'catalog says cur until main has pushed');
    assert.strictEqual(isSelected(ui, 'other'), false);
    await bridge.push({ active: ACTIVE('cur'), pending: { modelId: 'third', jobId: 'j1' }, jobs: { third: { phase: 'loading' } } });
    assert.deepStrictEqual(['cur', 'other', 'third'].map((id) => isSelected(ui, id)), [true, false, false], 'the pending row is not filled');
    assert.strictEqual(isPending(ui, 'third'), true);
    await bridge.push({ active: ACTIVE('third'), jobs: { third: { phase: 'ready' } } });
    assert.deepStrictEqual(['cur', 'other', 'third'].map((id) => isSelected(ui, id)), [false, false, true]);
    assert.strictEqual(isPending(ui, 'third'), false);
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

  test('a catalog-changed push refetches; leaving removes every listener', async (t) => {
    clock(t);
    const { ui, bridge } = await render({ entries: [CUR] });
    assert.strictEqual(bridge.asked('catalog').length, 1);
    bridge.entries.push(row('late', { state: 'installed' }));
    await bridge.emitChanged();
    await settle();
    assert.ok(hasRow(ui, 'late'));
    assert.strictEqual(bridge.listenerCount(), 3, 'catalog, install progress and selection');
    ui.unmount();
    assert.strictEqual(bridge.listenerCount(), 0);
  });
});

describe('picker: one click is one model:select', () => {
  test('a downloaded model: exactly one select call, no install, no engine:switch-model; the dot waits for main', async (t) => {
    clock(t);
    const { ui, page, bridge } = await render({ entries: [CUR, row('other', { state: 'installed' })] });
    await pick(ui, 'other');
    assert.deepStrictEqual(bridge.asked('select'), [['other']]);
    assert.deepStrictEqual(bridge.asked('install'), []);
    assert.deepStrictEqual(page.asked('engine:switch-model'), []);
    assert.strictEqual(isSelected(ui, 'other'), false, 'nothing moves until main says so');
    assert.strictEqual(isSelected(ui, 'cur'), true);
  });

  test('a model that is not downloaded: still ONE select call; the renderer never installs or switches by itself', async (t) => {
    clock(t);
    const { ui, page, bridge } = await render({ entries: [CUR, row('miss')] });
    await pick(ui, 'miss');
    assert.deepStrictEqual(bridge.asked('select'), [['miss']]);
    assert.deepStrictEqual(bridge.asked('install'), []);
    assert.deepStrictEqual(page.asked('engine:switch-model'), []);
    await bridge.emitChanged();
    await bridge.push({ active: ACTIVE('cur'), pending: { modelId: 'miss' }, jobs: { miss: { phase: 'ready' } } });
    assert.strictEqual(bridge.asked('select').length, 1, 'nothing in the renderer reacts by selecting again');
  });

  test('a refused select is one red line (main\'s reason) and the old model stays active', async (t) => {
    clock(t);
    const { ui } = await render({
      entries: [CUR, row('other', { state: 'installed' })],
      handlers: { select: () => ({ accepted: false, code: 'DAMAGED', reason: 'Model file is damaged' }) },
    });
    await pick(ui, 'other');
    assert.deepStrictEqual(status(ui, 'other'), { text: 'model file is damaged', red: true });
    assert.strictEqual(isSelected(ui, 'cur'), true);
    assert.strictEqual(isSelected(ui, 'other'), false);
  });

  test('a select main never answers says so on the row', async (t) => {
    clock(t);
    const { ui } = await render({ entries: [CUR, row('other', { state: 'installed' })], handlers: { select: () => new Promise(() => {}) } });
    const clicked = pick(ui, 'other');
    await advance(t, 180_000);
    await clicked;
    assert.ok(status(ui, 'other').red);
    const full = ui.all((n) => n.tag === 'span' && n.props.title === NO_REPLY_MESSAGE, rowNode(ui, 'other'));
    assert.strictEqual(full.length, 1, 'the full message is the row\'s title');
  });

  test('a select that throws is a red line, not a crash', async (t) => {
    clock(t);
    const { ui } = await render({ entries: [CUR, row('other', { state: 'installed' })], handlers: { select: () => { throw new Error('bridge gone'); } } });
    await pick(ui, 'other');
    assert.deepStrictEqual(status(ui, 'other'), { text: 'bridge gone', red: true });
  });

  test('the active model: a click does nothing; a failed job on it retries on click', async (t) => {
    clock(t);
    const { ui, bridge } = await render({ entries: [CUR] });
    await pick(ui, 'cur');
    assert.deepStrictEqual(bridge.asked('select'), []);
    await bridge.push({ active: ACTIVE('cur'), jobs: { cur: { phase: 'failed', reason: 'Model did not load' } } });
    assert.deepStrictEqual(status(ui, 'cur'), { text: 'model did not load', red: true });
    assert.strictEqual(isSelected(ui, 'cur'), true, 'still the active one');
    await pick(ui, 'cur');
    assert.deepStrictEqual(bridge.asked('select'), [['cur']]);
  });

  test('a click on the row main is already bringing up sends nothing more', async (t) => {
    clock(t);
    const { ui, bridge } = await render({ entries: [CUR, row('miss')] });
    await pick(ui, 'miss');
    await bridge.push({ active: ACTIVE('cur'), pending: { modelId: 'miss', jobId: 'j1' }, jobs: { miss: { phase: 'downloading', pct: 5 } } });
    await pick(ui, 'miss');
    assert.strictEqual(bridge.asked('select').length, 1);
  });
});

describe('picker: progress and phases come from the pushed selection', () => {
  const PENDING = { modelId: 'miss', jobId: 'j1' };
  const push = (bridge, job) => bridge.push({ active: ACTIVE('cur'), pending: PENDING, jobs: { miss: job } });

  test('queued, downloading with percent and a thin bar, verifying, loading: phase text, pending ring, the dot stays empty', async (t) => {
    clock(t);
    const { ui, bridge } = await render({ entries: [CUR, row('miss')] });
    await push(bridge, { phase: 'queued' });
    assert.deepStrictEqual(status(ui, 'miss'), { text: 'queued', red: false });
    assert.strictEqual(bar(ui, 'miss'), null);

    await push(bridge, { phase: 'downloading', pct: 47 });
    assert.deepStrictEqual(status(ui, 'miss'), { text: '47%', red: false });
    assert.strictEqual(bar(ui, 'miss'), 47, 'a thin bar in the row');

    await push(bridge, { phase: 'downloading' });
    assert.strictEqual(status(ui, 'miss').text, 'downloading…');
    assert.strictEqual(bar(ui, 'miss'), 0);

    await push(bridge, { phase: 'verifying' });
    assert.strictEqual(status(ui, 'miss').text, 'verifying…');
    assert.strictEqual(bar(ui, 'miss'), null);

    await push(bridge, { phase: 'loading' });
    assert.strictEqual(status(ui, 'miss').text, 'loading…');
    for (const phase of ['queued', 'downloading', 'verifying', 'loading']) {
      await push(bridge, { phase, pct: 10 });
      assert.strictEqual(isPending(ui, 'miss'), true, phase);
      assert.strictEqual(isSelected(ui, 'miss'), false, phase);
    }
    assert.strictEqual(isSelected(ui, 'cur'), true, 'the current model keeps the dot meanwhile');
  });

  test('ready and active: the dot fills, the bar and the pending ring go, the size is back', async (t) => {
    clock(t);
    const { ui, bridge } = await render({ entries: [CUR, row('miss')] });
    await push(bridge, { phase: 'downloading', pct: 90 });
    await bridge.push({ active: ACTIVE('miss'), jobs: { miss: { phase: 'ready' } } });
    assert.strictEqual(isSelected(ui, 'miss'), true);
    assert.strictEqual(isSelected(ui, 'cur'), false);
    assert.strictEqual(bar(ui, 'miss'), null);
    assert.strictEqual(isPending(ui, 'miss'), false);
    assert.strictEqual(status(ui, 'miss').text, '0.21 GB');
  });

  test('a failure is ONE red line (full reason in the title), the old model stays active, there is no Retry button; a click retries', async (t) => {
    clock(t);
    const { ui, bridge } = await render({ entries: [CUR, row('miss')] });
    await push(bridge, { phase: 'downloading', pct: 30 });
    await bridge.push({ active: ACTIVE('cur'), jobs: { miss: { phase: 'failed', reason: 'Network error: connection reset' } } });
    assert.deepStrictEqual(status(ui, 'miss'), { text: 'network error: connection res…', red: true });
    assert.ok(ui.all((n) => n.tag === 'span' && n.props.title === 'Network error: connection reset', rowNode(ui, 'miss')).length === 1);
    assert.strictEqual(isSelected(ui, 'cur'), true);
    assert.strictEqual(isPending(ui, 'miss'), false);
    assert.deepStrictEqual(rowButtons(ui, 'miss'), [], 'no Retry button: the click is the retry');

    await pick(ui, 'miss');
    assert.deepStrictEqual(bridge.asked('select'), [['miss']]);
    await push(bridge, { phase: 'downloading', pct: 2 });
    assert.deepStrictEqual(status(ui, 'miss'), { text: '2%', red: false }, 'the red line is gone');
  });

  test('a failure line replaces the busy text and never leaves a bar behind', async (t) => {
    clock(t);
    const { ui, bridge } = await render({ entries: [CUR, row('miss')] });
    await push(bridge, { phase: 'downloading', pct: 60 });
    assert.strictEqual(bar(ui, 'miss'), 60);
    await bridge.push({ active: ACTIVE('cur'), jobs: { miss: { phase: 'failed', reason: 'Disk full' } } });
    assert.strictEqual(bar(ui, 'miss'), null);
    assert.strictEqual(status(ui, 'miss').text, 'disk full');
  });

  test('supersede: a newer select while one is pending shows the newer job; the older row stops being busy', async (t) => {
    clock(t);
    const { ui, bridge } = await render({ entries: [CUR, row('a'), row('b', { state: 'installed' })] });
    await pick(ui, 'a');
    await bridge.push({ active: ACTIVE('cur'), pending: { modelId: 'a', jobId: 'j1' }, jobs: { a: { phase: 'downloading', pct: 40 } } });
    assert.strictEqual(status(ui, 'a').text, '40%');

    await pick(ui, 'b');
    assert.deepStrictEqual(bridge.asked('select'), [['a'], ['b']], 'each click is its own call; superseding is main\'s job');
    await bridge.push({ active: ACTIVE('cur'), pending: { modelId: 'b', jobId: 'j2' }, jobs: { b: { phase: 'loading' } } });
    assert.strictEqual(status(ui, 'b').text, 'loading…');
    assert.strictEqual(isPending(ui, 'b'), true);
    assert.strictEqual(isPending(ui, 'a'), false);
    assert.strictEqual(bar(ui, 'a'), null);
    assert.strictEqual(status(ui, 'a').text, '0.21 GB', 'the older one is idle again');

    await bridge.push({ active: ACTIVE('b'), jobs: { b: { phase: 'ready' } } });
    assert.deepStrictEqual(['cur', 'a', 'b'].map((id) => isSelected(ui, id)), [false, false, true]);
  });

  test('an older push (lower rev) arriving late is ignored', async (t) => {
    clock(t);
    const { ui, bridge } = await render({ entries: [CUR, row('miss')] });
    await bridge.push({ rev: 7, active: ACTIVE('cur'), pending: PENDING, jobs: { miss: { phase: 'downloading', pct: 70 } } });
    await bridge.push({ rev: 6, active: ACTIVE('cur'), pending: PENDING, jobs: { miss: { phase: 'downloading', pct: 10 } } });
    await bridge.push({ rev: 7, active: ACTIVE('cur'), pending: PENDING, jobs: { miss: { phase: 'queued' } } });
    assert.strictEqual(status(ui, 'miss').text, '70%');
  });

  test('close and reopen mid-download: the job lives in main, so the new panel shows it again (snapshot or catalog copy)', async (t) => {
    clock(t);
    const first = await render({ entries: [CUR, row('miss')] });
    await pick(first.ui, 'miss');
    await first.bridge.push({ active: ACTIVE('cur'), pending: PENDING, jobs: { miss: { phase: 'downloading', pct: 55 } } });
    assert.strictEqual(status(first.ui, 'miss').text, '55%');
    first.ui.unmount();
    assert.strictEqual(first.bridge.listenerCount(), 0);

    // Remounted: the same main (bridge) answers the snapshot, no new click.
    const again = await render({ bridge: first.bridge });
    assert.deepStrictEqual(status(again.ui, 'miss'), { text: '55%', red: false });
    assert.strictEqual(bar(again.ui, 'miss'), 55);
    assert.strictEqual(isPending(again.ui, 'miss'), true);
    assert.strictEqual(isSelected(again.ui, 'cur'), true);
    assert.strictEqual(first.bridge.asked('select').length, 1, 'no second select');
    await again.bridge.push({ active: ACTIVE('cur'), pending: PENDING, jobs: { miss: { phase: 'downloading', pct: 80 } } });
    assert.strictEqual(status(again.ui, 'miss').text, '80%', 'and it keeps following the pushes');
    again.ui.unmount();

    // A main with no snapshot call: the catalog row carries the job.
    const viaCatalog = await render({ entries: [CUR, row('miss', { job: { phase: 'verifying' } })] });
    assert.strictEqual(status(viaCatalog.ui, 'miss').text, 'verifying…');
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
      const { ui, bridge } = await render({ entries: [CUR, row('x', over)] });
      assert.deepStrictEqual(status(ui, 'x'), { text: shown, red: true });
      assert.deepStrictEqual(rowButtons(ui, 'x'), []);
      await pick(ui, 'x');
      assert.deepStrictEqual(bridge.asked('install'), []);
      assert.deepStrictEqual(bridge.asked('select'), []);
      assert.strictEqual(isSelected(ui, 'cur'), true);
      assert.deepStrictEqual(status(ui, 'x'), { text: shown, red: true });
    });
  }

  test('an installed copy of a model with no published download is still selectable', async (t) => {
    clock(t);
    const { ui, bridge } = await render({ entries: [CUR, row('kept', { source: 'none', state: 'installed' })] });
    await pick(ui, 'kept');
    assert.deepStrictEqual(bridge.asked('select'), [['kept']]);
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
    const { ui, bridge } = await render({ entries: ENTRIES() });
    await openMenu(ui, 'down');
    assert.deepStrictEqual(ui.all((n) => n.props?.role === 'menuitem', menuOf(ui, 'down')).map((n) => ui.text(n)), ['Re-download', 'Remove']);
    assert.deepStrictEqual(bridge.asked('select'), []);
    rowNode(ui, 'down').props.onMouseLeave();
    await settle();
    assert.strictEqual(menuOf(ui, 'down'), undefined, 'closes when the pointer leaves');
  });

  test('a row main is working on has no menu', async (t) => {
    clock(t);
    const { ui, bridge } = await render({ entries: ENTRIES() });
    await bridge.push({ active: ACTIVE('cur'), pending: { modelId: 'down' }, jobs: { down: { phase: 'loading' } } });
    assert.deepStrictEqual(rowButtons(ui, 'down'), []);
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

  test('Re-download is one install with {force:true}: no remove, and it never selects it', async (t) => {
    clock(t);
    const { ui, bridge } = await render({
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
    assert.deepStrictEqual(bridge.asked('select'), []);
    assert.strictEqual(isSelected(ui, 'cur'), true);
  });

  test('a re-download shows its percent in the row; the menu is gone while it runs', async (t) => {
    clock(t);
    const done = deferred();
    const { ui, bridge } = await render({ entries: ENTRIES(), handlers: { install: async () => { await done.promise; return { success: true, data: { state: 'installed' } }; } } });
    await openMenu(ui, 'down');
    const clicked = ui.click(menuItem(ui, 'down', 'Re-download'));
    await settle();
    bridge.emitProgress({ modelId: 'down', pct: 33 });
    await settle();
    assert.deepStrictEqual(status(ui, 'down'), { text: '33%', red: false });
    assert.strictEqual(bar(ui, 'down'), 33);
    assert.deepStrictEqual(rowButtons(ui, 'down'), []);
    done.resolve();
    await clicked;
    await settle();
    assert.strictEqual(status(ui, 'down').text, '0.21 GB');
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
  const OTHER = () => row('other', {
    label: 'Other', short: 'Oth', state: 'installed', source: 'mirror', version: '2.1',
    details: { path: '/models/other', installedAt: '2026-12-01T10:00:00Z' },
  });

  test('when main makes a row active its details go to the debug log and none to the row', async (t) => {
    clock(t);
    const { ui, page, bridge } = await render({ entries: [CUR, OTHER()] });
    await pick(ui, 'other');
    assert.deepStrictEqual(logged(page), [], 'a click alone logs nothing: it is not selected yet');
    await bridge.push({ active: ACTIVE('other'), jobs: { other: { phase: 'ready' } } });
    const lines = logged(page);
    assert.ok(lines.some((l) => l.startsWith('Model selected: Oth (other/int8, cpu)')), lines.join('\n'));
    for (const want of ['source: GitHub mirror', 'size on disk: 220.0 MB', 'version: 2.1', 'licence: CC-BY-4.0', 'requirements: Runs in the bundled sherpa-onnx CPU engine',
      'path: /models/other', 'installedAt: 2026-12-01T10:00:00Z']) {
      assert.ok(lines.some((l) => l.includes(want)), `${want} in ${lines.join('\n')}`);
    }
    assert.strictEqual(rowText(ui, 'other'), 'Oth0.21 GB');
  });

  test('a download that finishes logs "installed" once, then "selected"; the first snapshot logs nothing', async (t) => {
    clock(t);
    const { ui, page, bridge } = await render({ entries: [CUR, row('miss', { short: 'Miss', source: 'huggingface' })] });
    await bridge.push({ active: ACTIVE('cur'), jobs: {} });
    assert.deepStrictEqual(logged(page), []);
    await pick(ui, 'miss');
    await bridge.push({ active: ACTIVE('cur'), pending: { modelId: 'miss' }, jobs: { miss: { phase: 'downloading', pct: 50 } } });
    await bridge.push({ active: ACTIVE('cur'), pending: { modelId: 'miss' }, jobs: { miss: { phase: 'loading' } } });
    await bridge.push({ active: ACTIVE('miss'), jobs: { miss: { phase: 'ready' } } });
    const lines = logged(page);
    assert.strictEqual(lines.filter((l) => l.startsWith('Model installed: Miss (miss/int8, cpu)')).length, 1, lines.join('\n'));
    assert.ok(lines.some((l) => l.includes('source: Hugging Face (pinned revision)')));
    assert.ok(lines.some((l) => l.startsWith('Model selected: Miss')), 'then it is selected');
  });

  test('a failed job logs no details', async (t) => {
    clock(t);
    const { ui, page, bridge } = await render({ entries: [CUR, OTHER()] });
    await pick(ui, 'other');
    await bridge.push({ active: ACTIVE('cur'), jobs: { other: { phase: 'failed', reason: 'no' } } });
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

  test('a server model is one click: one select and the fields open; an unreachable one says so; a refusal is its red line', async (t) => {
    clock(t);
    const { ui, bridge } = await render({
      entries: [CUR, row('srv', { group: 'server', state: 'available' }), row('gone', { group: 'server', state: 'available', reachable: false })],
      handlers: { select: (id) => (id === 'srv' ? { accepted: false, code: 'NO_ENDPOINT', reason: 'Remote endpoint not configured' } : { accepted: true, jobId: 'j' }) },
    });
    assert.deepStrictEqual(status(ui, 'gone'), { text: 'server not reachable', red: true });
    await pick(ui, 'srv');
    assert.deepStrictEqual(bridge.asked('select'), [['srv']]);
    assert.strictEqual(ui.all((n) => n.tag === 'input').length, 2, 'the address fields are open');
    assert.strictEqual(status(ui, 'srv').red, true);
    assert.strictEqual(isSelected(ui, 'cur'), true);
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
    assert.strictEqual(view.shortReason('GPU ran out of memory.'), 'GPU ran out of memory');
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

  test('rowStatus priority: blocked, then a refusal, then main\'s job, then progress, then the plain size', () => {
    const e = (over) => view.normalizeCatalog([row('p', over)])[0];
    const job = (phase, extra = {}) => ({ phase, pct: null, reason: null, ...extra });
    assert.strictEqual(view.rowStatus(e({ status: 'unavailable', statusReason: 'No.' }), { error: 'boom' }).text, 'no');
    assert.strictEqual(view.rowStatus(e({}), { error: 'Boom happened' }).text, 'boom happened');
    assert.strictEqual(view.rowStatus(e({}), { error: 'Boom', job: job('downloading', { pct: 5 }) }).text, 'boom');
    assert.deepStrictEqual(view.rowStatus(e({}), { job: job('downloading', { pct: 12.4 }) }), { text: '12%', tone: 'busy', bar: 12.4, pending: true });
    assert.deepStrictEqual(view.rowStatus(e({ state: 'installed' }), { job: job('loading') }), { text: 'loading…', tone: 'busy', bar: null, pending: true });
    assert.strictEqual(view.rowStatus(e({}), { job: job('failed', { reason: 'Did not load. More.' }) }).text, 'did not load');
    assert.strictEqual(view.rowStatus(e({ state: 'installed' }), { job: job('ready') }).text, '0.21 GB');
    assert.strictEqual(view.rowStatus(e({ job: { phase: 'verifying' } }), {}).text, 'verifying…', 'the catalog\'s own copy of the job');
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

  test('normalizeSelection: flat push or {success,data} snapshot; no rev or garbage is not a selection; bad jobs dropped', () => {
    const sel = { rev: 3, active: { modelId: 'a', engine: 'cpu' }, pending: { modelId: 'b', jobId: 'j' }, jobs: { b: { phase: 'DOWNLOADING', pct: 140 }, c: { phase: 'weird' }, d: null } };
    const flat = view.normalizeSelection(sel);
    assert.deepStrictEqual(flat, { rev: 3, active: { modelId: 'a', engine: 'cpu' }, pending: { modelId: 'b' }, jobs: { b: { phase: 'downloading', pct: 100, reason: null } } });
    assert.deepStrictEqual(view.normalizeSelection({ success: true, data: sel }), flat);
    assert.strictEqual(view.normalizeSelection({ active: { modelId: 'a' } }), null);
    assert.strictEqual(view.normalizeSelection(null), null);
    assert.strictEqual(view.normalizeSelection('x'), null);
    assert.strictEqual(view.normalizeSelection({ rev: 1 }).active, null);
  });

  test('jobBusy / jobFailed / settledJobs', () => {
    const j = (phase) => ({ phase, pct: null, reason: null });
    assert.deepStrictEqual(['queued', 'downloading', 'verifying', 'loading', 'ready', 'failed'].map((p) => view.jobBusy(j(p))), [true, true, true, true, false, false]);
    assert.strictEqual(view.jobFailed(j('failed')), true);
    assert.strictEqual(view.jobBusy(null), false);
    const sel = (jobs) => ({ rev: 1, active: null, pending: null, jobs });
    assert.deepStrictEqual(view.settledJobs(sel({ a: j('loading'), b: j('ready') }), sel({ a: j('ready'), b: j('ready'), c: j('failed'), d: j('queued') })), ['a', 'c']);
    assert.deepStrictEqual(view.settledJobs(null, sel({ a: j('ready') })), ['a']);
  });

  test('reply helpers read both the flat and the wrapped shapes', () => {    assert.strictEqual(view.replyError({ error: 'flat' }, 'x'), 'flat');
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
    await api.catalog();
    await api.refreshRemote();   // the server list arrives in the background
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

describe('evidence and blocker wording (never "experimental")', () => {
  test('a ready row shows the real run; the line is in the log details', () => {
    const e = view.normalizeEntry({
      id: 'local-x', label: 'X', status: 'ready',
      evidence: { machine: 'dev box', date: '2026-12-15', wer: 0, rtf: 1.19, loadMs: 9317 },
      blockerSource: 'https://example.org/why',
    });
    assert.strictEqual(e.evidenceLine, 'tested 2026-12-15: WER 0.00, load 9.3 s, 1.19x real time (dev box)');
    assert.strictEqual(e.blockerSource, 'https://example.org/why');
    const lines = view.detailLogLines(e, 'selected').join('\n');
    assert.match(lines, /evidence: tested 2026-12-15/);
    assert.match(lines, /blocked by: https:\/\/example\.org\/why/);
  });

  test('no record, no line; a bad record, no line', () => {
    assert.strictEqual(view.evidenceLineOf(undefined), null);
    assert.strictEqual(view.evidenceLineOf({ wer: 'x', rtf: 1, loadMs: 2 }), null);
    assert.strictEqual(view.normalizeEntry({ id: 'a', label: 'A' }).evidenceLine, null);
  });

  test('a blocked row shows its true short reason in red, with the full reason as the tooltip', () => {
    const e = view.normalizeEntry({
      id: 'local-y', label: 'Y', status: 'unavailable',
      statusReason: 'The model runs on ONNX Runtime CPU, but its published files are not in the layout our CPU engine reads.',
      shortReason: 'needs conversion + hosting',
    });
    const s = view.rowStatus(e);
    assert.deepStrictEqual([s.text, s.tone], ['needs conversion + hosting', 'error']);
    assert.match(s.title, /ONNX Runtime CPU/);
  });
});
