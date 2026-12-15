/**
 * The model picker (SettingsPanel + ModelCard + model-catalog-view) against a
 * fake `window.electron.model`. Done-check 4 reads straight off the test names:
 * groups listing, state chips, install, cancel, remove, unavailable collapsed,
 * experimental confirm.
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
const quiet = { log: console.log, warn: console.warn, error: console.error };
afterEach(() => {
  while (mounted.length) mounted.pop().unmount();
  Object.assign(console, quiet);
});

function clock(t) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  console.log = console.warn = console.error = () => {};
}
const advance = async (t, ms) => { await settle(); t.mock.timers.tick(ms); await settle(); };

async function render({ entries, handlers, ipc = {}, props = {}, bridge = fakeModelBridge(entries, handlers) } = {}) {
  const page = fakeWindow({ ipc: { 'engine:switch-model': () => ({ success: true }), ...ipc } });
  if (bridge) page.window.electron.model = bridge;
  // The one thing that must never be used for a confirm.
  page.window.confirm = () => { throw new Error('window.confirm must not be used'); };
  const ui = mount(SettingsPanel, props);
  mounted.push(ui);
  await settle();
  return { ui, page, bridge };
}

const card = (ui, id) => ui.one((n) => n.props?.['data-model-id'] === id, `card ${id}`);
const cardText = (ui, id) => ui.text(card(ui, id));
const buttons = (ui, id) => ui.all((n) => n.tag === 'button', card(ui, id)).map((n) => ui.text(n));
const press = (ui, id, label) => {
  const found = ui.all((n) => n.tag === 'button' && ui.text(n) === label, card(ui, id));
  assert.strictEqual(found.length, 1, `one "${label}" on ${id}; has ${JSON.stringify(buttons(ui, id))}`);
  return ui.click(found[0]);
};
const hasCard = (ui, id) => ui.all((n) => n.props?.['data-model-id'] === id).length > 0;

const CPU = row('cpu-one', { label: 'CPU One' });
const GPU = row('gpu-one', { label: 'GPU One', group: 'webgpu', variant: 'fp16', requires: { backend: 'webgpu', shaderF16: true, minVramMB: null } });
const SERVER = row('srv-one', { label: 'Server One', group: 'server', state: 'installed', sizes: null, licence: null, requires: null });

describe('model picker: groups listing', () => {
  test('three groups are listed in order, each model under its own group', async (t) => {
    clock(t);
    const { ui } = await render({ entries: [row('cpu-a'), row('gpu-a', { group: 'webgpu' }), row('srv-a', { group: 'server', state: 'installed' })] });
    const text = ui.text();
    const at = (s) => { const i = text.indexOf(s); assert.ok(i >= 0, `${s} in ${text}`); return i; };
    assert.ok(at('CPU (this PC)') < at('Model cpu-a'));
    assert.ok(at('Model cpu-a') < at('GPU – WebGPU (this PC)'));
    assert.ok(at('GPU – WebGPU (this PC)') < at('Model gpu-a'));
    assert.ok(at('Model gpu-a') < at('Server (URL)'));
    assert.ok(at('Server (URL)') < at('Model srv-a'));
  });

  test('older group spellings (local, remote) still land in the right group', () => {
    const [a, b] = view.normalizeCatalog({ models: [{ id: 'x', group: 'local' }, { id: 'y', group: 'remote' }] });
    assert.strictEqual(a.group, 'cpu');
    assert.strictEqual(b.group, 'server');
  });

  test('a card shows label, publisher, languages, size, licence, requirements; measured only when present', async (t) => {
    clock(t);
    const { ui } = await render({ entries: [
      row('cpu-a', { languages: ['en', 'de'] }),
      row('cpu-b', { measured: { wer: 4.2, secondsPer5sClip: 0.8 } }),
    ] });
    const a = cardText(ui, 'cpu-a');
    assert.match(a, /Model cpu-a/);
    assert.match(a, /Acme Labs · en, de · 200\.0 MB download · 220\.0 MB on disk/);
    assert.match(a, /CC-BY-4\.0 · Model cpu-a by Acme Labs · licence/);
    assert.match(a, /Runs in the bundled sherpa-onnx CPU engine \(sherpa-onnx 1\.12 or newer\)/);
    assert.doesNotMatch(a, /Measured/, 'no harness numbers, so no numbers');
    assert.match(cardText(ui, 'cpu-b'), /Measured: wer 4\.2 · secondsPer5sClip 0\.8|Measured: wer 4\.2 · seconds Per5s Clip 0\.8/);
  });

  test('a WebGPU card says GPU memory is not measured when the catalog has no number', async (t) => {
    clock(t);
    const { ui } = await render({ entries: [GPU] });
    assert.match(cardText(ui, 'gpu-one'), /WebGPU \+ shader-f16; GPU memory not measured/);
  });

  test('the literal quality and star tables and the model-status poll are gone', async (t) => {
    clock(t);
    const { ui, page } = await render({ entries: [{ ...CPU, state: 'installed', selected: true }, { ...GPU, state: 'installed' }], ipc: { 'webgpu:model-status': () => ({ downloaded: false }) } });
    await press(ui, 'gpu-one', 'Use');
    await advance(t, 30_000);
    assert.doesNotMatch(ui.text(), /Quality|Rating|99%|98%|97%/);
    assert.deepStrictEqual(page.asked('webgpu:model-status'), [], 'nothing polls the GPU model');
    assert.deepStrictEqual(page.asked('engine:list-models'), [], 'the picker is built from model:catalog only');
  });

  test('without the model bridge the panel says so instead of showing an empty picker', async (t) => {
    clock(t);
    const { ui } = await render({ bridge: null });
    assert.match(ui.text(), /The model list is not available in this build/);
  });

  test('a catalog that fails says why, a catalog main never answers says so', async (t) => {
    clock(t);
    const bridge = fakeModelBridge([]);
    bridge.catalog = async () => ({ success: false, error: 'registry unreadable' });
    const failed = await render({ bridge });
    assert.match(failed.ui.text(), /registry unreadable/);
    failed.ui.unmount();

    const silent = fakeModelBridge([]);
    silent.catalog = () => new Promise(() => {});
    const { ui } = await render({ bridge: silent });
    await advance(t, 30_000);
    assert.ok(ui.text().includes(NO_REPLY_MESSAGE), ui.text());
  });
});

describe('model picker: state chips', () => {
  const chipOf = (ui, id) => cardText(ui, id);

  test('installed, not installed, queued, damaged, missing, partly downloaded and failed each have a chip', async (t) => {
    clock(t);
    const states = ['installed', 'not-installed', 'queued', 'damaged', 'missing', 'partial', 'failed'];
    const { ui } = await render({ entries: states.map((s) => row(`m-${s}`, { state: s })) });
    const expect = {
      installed: 'Installed', 'not-installed': 'Not installed', queued: 'Queued', damaged: 'Damaged',
      missing: 'Missing', partial: 'Partly downloaded', failed: 'Failed',
    };
    for (const s of states) assert.ok(chipOf(ui, `m-${s}`).includes(expect[s]), `${s}: ${chipOf(ui, `m-${s}`)}`);
  });

  test('a downloading chip carries the real percent from the catalog and from progress pushes', async (t) => {
    clock(t);
    const { ui, bridge } = await render({ entries: [row('m-dl', { state: 'downloading', progress: { pct: 12 } })] });
    assert.ok(cardText(ui, 'm-dl').includes('Downloading 12%'));
    bridge.emitProgress({ modelId: 'm-dl', variant: 'int8', loaded: 47, total: 100, pct: 47 });
    await settle();
    assert.ok(cardText(ui, 'm-dl').includes('Downloading 47%'));
    bridge.emitProgress({ modelId: 'someone-else', pct: 90 });
    await settle();
    assert.ok(cardText(ui, 'm-dl').includes('Downloading 47%'), 'another model never moves this bar');
  });

  test('an experimental row carries an Experimental chip, an unavailable row is not in the groups', async (t) => {
    clock(t);
    const { ui } = await render({ entries: [row('m-x', { status: 'experimental', statusReason: 'Experimental: not yet tested in this app.' }), row('m-u', { status: 'unavailable', statusReason: 'Needs a newer runtime.' })] });
    assert.match(cardText(ui, 'm-x'), /Experimental: not yet tested in this app\./);
    assert.ok(buttons(ui, 'm-x').includes('Install'));
    assert.ok(!hasCard(ui, 'm-u'));
  });

  test('the selected model is marked, and a failed load shows Failed to load with Retry', async (t) => {
    clock(t);
    const entries = [row('m-sel', { state: 'installed', selected: true }), row('m-other', { state: 'installed' })];
    const { ui, page } = await render({ entries });
    assert.match(cardText(ui, 'm-sel'), /Selected/);
    assert.deepStrictEqual(buttons(ui, 'm-sel'), ['Verify'], 'the selected model cannot be removed');

    await ui.update({ engineState: { engine: 'local', modelId: 'm-sel', status: 'failed' } });
    assert.match(cardText(ui, 'm-sel'), /Failed to load/);
    await press(ui, 'm-sel', 'Retry');
    assert.deepStrictEqual(page.asked('engine:switch-model'), [['m-sel']]);
  });

  test('the engine record shows loading and download progress on the selected card only', async (t) => {
    clock(t);
    const { ui } = await render({ entries: [row('m-sel', { state: 'installed', selected: true }), row('m-other', { state: 'installed' })] });
    await ui.update({ engineState: { engine: 'webgpu', modelId: 'm-sel', status: 'downloading', progress: { pct: 33 } } });
    assert.match(cardText(ui, 'm-sel'), /Downloading 33%/);
    assert.doesNotMatch(cardText(ui, 'm-other'), /Downloading/);
    await ui.update({ engineState: { engine: 'webgpu', modelId: 'm-sel', status: 'loading' } });
    assert.match(cardText(ui, 'm-sel'), /Loading\.\.\./);
  });

  test('a catalog-changed push refetches; leaving removes both listeners', async (t) => {
    clock(t);
    const entries = [row('m-a')];
    const { ui, bridge } = await render({ entries });
    assert.strictEqual(bridge.asked('catalog').length, 1);
    entries[0] = { ...entries[0], state: 'installed' };
    await bridge.emitChanged();
    await settle();
    assert.match(cardText(ui, 'm-a'), /Installed/);
    assert.strictEqual(bridge.listenerCount(), 2);
    ui.unmount();
    assert.strictEqual(bridge.listenerCount(), 0);
  });
});

describe('model picker: use', () => {
  test('selecting an installed model is one call and no install', async (t) => {
    clock(t);
    const { ui, page, bridge } = await render({ entries: [row('m-sel', { state: 'installed', selected: true }), row('m-b', { state: 'installed' })] });
    await press(ui, 'm-b', 'Use');
    assert.deepStrictEqual(page.asked('engine:switch-model'), [['m-b']]);
    assert.deepStrictEqual(bridge.asked('install'), []);
    assert.match(cardText(ui, 'm-b'), /Selected/);
    assert.doesNotMatch(cardText(ui, 'm-sel'), /Selected/);
  });

  test('a rejected selection says why on the card and does not select it', async (t) => {
    clock(t);
    const { ui } = await render({ entries: [row('m-b', { state: 'installed' })], ipc: { 'engine:switch-model': () => ({ success: false, error: 'Nope: runtime missing' }) } });
    await press(ui, 'm-b', 'Use');
    assert.match(cardText(ui, 'm-b'), /Nope: runtime missing/);
    assert.doesNotMatch(cardText(ui, 'm-b'), /Selected/);
  });

  test('a switch main never answers says so on the card', async (t) => {
    clock(t);
    const { ui } = await render({ entries: [row('m-b', { state: 'installed' })], ipc: { 'engine:switch-model': () => new Promise(() => {}) } });
    const clicked = press(ui, 'm-b', 'Use');
    await advance(t, 180_000);
    await clicked;
    assert.ok(cardText(ui, 'm-b').includes(NO_REPLY_MESSAGE), cardText(ui, 'm-b'));
  });

  test('a server model opens the address fields; a warning keeps it selected with a note', async (t) => {
    clock(t);
    const { ui } = await render({ entries: [CPU, SERVER], ipc: { 'engine:switch-model': () => ({ success: true, warning: 'Server has no switch route' }) } });
    assert.strictEqual(ui.all((n) => n.tag === 'input').length, 0, 'fields hidden while a local model is the choice');
    await press(ui, 'srv-one', 'Use');
    assert.ok(ui.all((n) => n.tag === 'input').length >= 2);
    assert.match(cardText(ui, 'srv-one'), /Server has no switch route/);
    assert.match(cardText(ui, 'srv-one'), /Selected/);
  });
});

describe('model picker: install', () => {
  test('Install asks main for the row\'s variant, then shows Installed; it never switches', async (t) => {
    clock(t);
    const entries = [row('m-a')];
    const gate = deferred();
    const { ui, page, bridge } = await render({
      entries,
      handlers: { install: async () => { await gate.promise; entries[0] = { ...entries[0], state: 'installed' }; return { success: true, data: { state: 'installed' } }; } },
    });
    await press(ui, 'm-a', 'Install');
    assert.deepStrictEqual(bridge.asked('install'), [['m-a', 'int8']]);
    assert.match(cardText(ui, 'm-a'), /Queued/, 'asked, not yet started: honest chip');
    assert.deepStrictEqual(buttons(ui, 'm-a'), ['Cancel']);
    gate.resolve();
    await settle();
    assert.match(cardText(ui, 'm-a'), /Installed/);
    assert.deepStrictEqual(page.asked('engine:switch-model'), []);
  });

  test('a failed install shows main\'s reason verbatim and offers Retry', async (t) => {
    clock(t);
    const entries = [row('m-a')];
    const { ui, bridge } = await render({
      entries,
      handlers: { install: async () => { entries[0] = { ...entries[0], state: 'failed' }; return { success: false, code: 'DISK_SPACE', error: 'Not enough disk space: need 1.2 GB, have 0.4 GB' }; } },
    });
    await press(ui, 'm-a', 'Install');
    assert.match(cardText(ui, 'm-a'), /Not enough disk space: need 1\.2 GB, have 0\.4 GB/);
    assert.deepStrictEqual(buttons(ui, 'm-a'), ['Retry']);
    await press(ui, 'm-a', 'Retry');
    assert.strictEqual(bridge.asked('install').length, 2);
  });

  test('Install and use switches only after the install succeeded', async (t) => {
    clock(t);
    const entries = [row('m-a'), row('m-cur', { state: 'installed', selected: true })];
    const gate = deferred();
    const { ui, page } = await render({
      entries,
      handlers: { install: async () => { await gate.promise; entries[0] = { ...entries[0], state: 'installed' }; return { success: true, data: { state: 'installed' } }; } },
    });
    await press(ui, 'm-a', 'Install and use');
    assert.deepStrictEqual(page.asked('engine:switch-model'), [], 'the current model keeps working while it downloads');
    assert.match(cardText(ui, 'm-cur'), /Selected/);
    gate.resolve();
    await settle();
    assert.deepStrictEqual(page.asked('engine:switch-model'), [['m-a']]);
    assert.match(cardText(ui, 'm-a'), /Selected/);
  });

  test('S4: a manual selection made while the download ran is never overridden when it finishes', async (t) => {
    clock(t);
    const entries = [row('m-a'), row('m-b', { state: 'installed' }), row('m-cur', { state: 'installed', selected: true })];
    const gate = deferred();
    const { ui, page } = await render({
      entries,
      handlers: { install: async () => { await gate.promise; entries[0] = { ...entries[0], state: 'installed' }; return { success: true, data: { state: 'installed' } }; } },
    });
    await press(ui, 'm-a', 'Install and use');
    await press(ui, 'm-b', 'Use');
    assert.deepStrictEqual(page.asked('engine:switch-model'), [['m-b']]);
    gate.resolve();
    await settle();
    assert.deepStrictEqual(page.asked('engine:switch-model'), [['m-b']], 'the later explicit choice stands');
  });

  test('S4: when main only acknowledges the install, a manual selection still cancels the switch', async (t) => {
    clock(t);
    const entries = [row('m-a'), row('m-b', { state: 'installed' }), row('m-cur', { state: 'installed', selected: true })];
    const { ui, page, bridge } = await render({
      entries,
      handlers: { install: async () => { entries[0] = { ...entries[0], state: 'downloading' }; return { success: true, data: { state: 'queued' } }; } },
    });
    await press(ui, 'm-a', 'Install and use');
    await press(ui, 'm-b', 'Use');
    entries[0] = { ...entries[0], state: 'installed' };
    await bridge.emitChanged();
    await settle();
    assert.deepStrictEqual(page.asked('engine:switch-model'), [['m-b']]);
  });

  test('Install and use that fails never switches, and the current model stays selected', async (t) => {
    clock(t);
    const entries = [row('m-a'), row('m-cur', { state: 'installed', selected: true })];
    const { ui, page } = await render({
      entries,
      handlers: { install: async () => ({ success: false, code: 'SHA_MISMATCH', error: 'File failed its check' }) },
    });
    await press(ui, 'm-a', 'Install and use');
    assert.deepStrictEqual(page.asked('engine:switch-model'), []);
    assert.match(cardText(ui, 'm-cur'), /Selected/);
    assert.match(cardText(ui, 'm-a'), /File failed its check/);
  });

  test('when main only acknowledges the install, the catalog decides when Install and use switches', async (t) => {
    clock(t);
    const entries = [row('m-a')];
    const { ui, page, bridge } = await render({
      entries,
      handlers: { install: async () => { entries[0] = { ...entries[0], state: 'downloading' }; return { success: true, data: { state: 'queued' } }; } },
    });
    await press(ui, 'm-a', 'Install and use');
    assert.deepStrictEqual(page.asked('engine:switch-model'), []);
    await bridge.emitChanged();
    await settle();
    assert.deepStrictEqual(page.asked('engine:switch-model'), [], 'still downloading');
    entries[0] = { ...entries[0], state: 'installed' };
    await bridge.emitChanged();
    await settle();
    assert.deepStrictEqual(page.asked('engine:switch-model'), [['m-a']]);
  });
});

describe('model picker: cancel', () => {
  test('Cancel on a running install asks main to cancel, and a cancelled install is not shown as an error', async (t) => {
    clock(t);
    const entries = [row('m-a')];
    const gate = deferred();
    const { ui, bridge, page } = await render({
      entries,
      handlers: { install: async () => { await gate.promise; return { success: false, code: 'CANCELLED', cancelled: true, error: 'cancelled' }; } },
    });
    await press(ui, 'm-a', 'Install and use');
    assert.deepStrictEqual(buttons(ui, 'm-a'), ['Cancel']);
    await press(ui, 'm-a', 'Cancel');
    assert.deepStrictEqual(bridge.asked('cancel'), [['m-a', 'int8']]);
    gate.resolve();
    await settle();
    assert.doesNotMatch(cardText(ui, 'm-a'), /cancelled|Failed/);
    assert.deepStrictEqual(buttons(ui, 'm-a'), ['Install', 'Install and use']);
    assert.deepStrictEqual(page.asked('engine:switch-model'), [], 'a cancelled install-and-use never switches');
  });

  test('a queued download started elsewhere can be cancelled from its card', async (t) => {
    clock(t);
    const { ui, bridge } = await render({ entries: [row('m-q', { state: 'queued' })] });
    await press(ui, 'm-q', 'Cancel');
    assert.deepStrictEqual(bridge.asked('cancel'), [['m-q', 'int8']]);
  });

  test('a cancel main refuses says why', async (t) => {
    clock(t);
    const { ui } = await render({ entries: [row('m-q', { state: 'downloading' })], handlers: { cancel: async () => ({ success: false, error: 'not installing' }) } });
    await press(ui, 'm-q', 'Cancel');
    assert.match(cardText(ui, 'm-q'), /not installing/);
  });
});

describe('model picker: remove', () => {
  test('Remove asks first, names the bytes freed, and removes only on Confirm', async (t) => {
    clock(t);
    const entries = [row('m-a', { state: 'installed', sizes: { downloadBytes: 1000 * MB, diskBytes: 1200 * MB } }), row('m-cur', { state: 'installed', selected: true })];
    const { ui, bridge } = await render({
      entries,
      handlers: { remove: async () => { entries[0] = { ...entries[0], state: 'not-installed' }; return { success: true, data: { freedBytes: 1200 * MB } }; } },
    });
    await press(ui, 'm-a', 'Remove');
    assert.deepStrictEqual(bridge.asked('remove'), [], 'nothing deleted by the first click');
    assert.match(cardText(ui, 'm-a'), /Remove Model m-a\? This frees 1\.17 GB\./);
    await press(ui, 'm-a', 'Keep');
    assert.deepStrictEqual(bridge.asked('remove'), []);
    assert.deepStrictEqual(buttons(ui, 'm-a'), ['Use', 'Verify', 'Remove']);

    await press(ui, 'm-a', 'Remove');
    await press(ui, 'm-a', 'Confirm remove');
    assert.deepStrictEqual(bridge.asked('remove'), [['m-a', 'int8']]);
    assert.match(cardText(ui, 'm-a'), /Not installed/);
    assert.match(cardText(ui, 'm-a'), /Removed\. Freed 1\.17 GB\./);
  });

  test('the selected and the bundled model have no Remove button; a refusal from main is shown verbatim', async (t) => {
    clock(t);
    const refusal = 'This model is selected. Switch to another model first, then remove it.';
    const { ui } = await render({
      entries: [row('m-cur', { state: 'installed', selected: true }), row('m-bundled', { state: 'installed', bundled: true }), row('m-b', { state: 'installed' })],
      handlers: { remove: async () => ({ success: false, code: 'SELECTED', error: refusal }) },
    });
    assert.ok(!buttons(ui, 'm-cur').includes('Remove'));
    assert.ok(!buttons(ui, 'm-bundled').includes('Remove'));
    await press(ui, 'm-b', 'Remove');
    await press(ui, 'm-b', 'Confirm remove');
    assert.ok(cardText(ui, 'm-b').includes(refusal));
  });

  test('a partly downloaded model offers Retry and Remove', async (t) => {
    clock(t);
    const { ui } = await render({ entries: [row('m-p', { state: 'partial' })] });
    assert.deepStrictEqual(buttons(ui, 'm-p'), ['Retry', 'Remove']);
  });

  test('Verify says every file matches, or that the model is damaged', async (t) => {
    clock(t);
    let reply = { success: true, data: { ok: true, damaged: [] } };
    const { ui, bridge } = await render({ entries: [row('m-b', { state: 'installed' })], handlers: { verify: async () => reply } });
    await press(ui, 'm-b', 'Verify');
    assert.deepStrictEqual(bridge.asked('verify'), [['m-b', 'int8', { wait: true }]], 'asks for the result rather than waiting for a push');
    assert.match(cardText(ui, 'm-b'), /Verified: every file matches/);
    reply = { success: true, data: { ok: false, damaged: ['a.onnx', 'b.bin'] } };
    await press(ui, 'm-b', 'Verify');
    assert.match(cardText(ui, 'm-b'), /Damaged: 2 file\(s\) did not match/);
    assert.doesNotMatch(cardText(ui, 'm-b'), /Verified/);
  });

  test('a damaged model offers Repair, which installs again', async (t) => {
    clock(t);
    const { ui, bridge } = await render({ entries: [row('m-d', { state: 'damaged' })] });
    assert.deepStrictEqual(buttons(ui, 'm-d'), ['Repair', 'Verify', 'Remove']);
    await press(ui, 'm-d', 'Repair');
    assert.strictEqual(bridge.asked('install').length, 1);
  });
});

describe('model picker: unavailable collapsed', () => {
  const UNAVAILABLE = [
    row('u-cpu', { label: 'Cohere Like', status: 'unavailable', statusReason: 'Needs a sherpa-onnx release newer than v2.0.4.' }),
    row('u-gpu', { label: 'Whistle Like', group: 'webgpu', status: 'unavailable', statusReason: 'Needs the Whistle WebGPU runtime, which this version does not include.' }),
  ];

  test('unavailable rows are hidden under a collapsed "Not available in this version" with a count', async (t) => {
    clock(t);
    const { ui } = await render({ entries: [CPU, ...UNAVAILABLE] });
    assert.match(ui.text(), /Not available in this version \(2\)/);
    assert.ok(!hasCard(ui, 'u-cpu') && !hasCard(ui, 'u-gpu'));
    assert.doesNotMatch(ui.text(), /Needs a sherpa-onnx release/);
  });

  test('expanded, each row shows its reason verbatim and has no button at all', async (t) => {
    clock(t);
    const { ui, bridge } = await render({ entries: [CPU, ...UNAVAILABLE] });
    await ui.click(ui.one((n) => n.tag === 'button' && /Not available in this version/.test(ui.text(n)), 'toggle'));
    assert.ok(cardText(ui, 'u-cpu').includes('Needs a sherpa-onnx release newer than v2.0.4.'));
    assert.ok(cardText(ui, 'u-gpu').includes('Needs the Whistle WebGPU runtime, which this version does not include.'));
    assert.match(cardText(ui, 'u-cpu'), /Unavailable/);
    assert.deepStrictEqual(buttons(ui, 'u-cpu'), []);
    assert.deepStrictEqual(buttons(ui, 'u-gpu'), []);
    assert.deepStrictEqual(bridge.asked('install'), []);
    // Collapsing again hides them.
    await ui.click(ui.one((n) => n.tag === 'button' && /Not available in this version/.test(ui.text(n)), 'toggle'));
    assert.ok(!hasCard(ui, 'u-cpu'));
  });

  test('no list at all when nothing is unavailable', async (t) => {
    clock(t);
    const { ui } = await render({ entries: [CPU] });
    assert.doesNotMatch(ui.text(), /Not available in this version/);
  });

  test('an unavailable row can never get an Install action, whatever state it reports', () => {
    for (const state of ['not-installed', 'installed', 'failed', 'partial', 'damaged', 'missing', 'queued']) {
      const [entry] = view.normalizeCatalog([row('u', { status: 'unavailable', state })]);
      assert.deepStrictEqual(view.actionsFor(entry).filter((a) => /install|retry|repair/.test(a.id)), [], state);
    }
  });
});

describe('model picker: experimental confirm', () => {
  const XP = row('m-x', { label: 'Risky One', status: 'experimental', statusReason: 'Experimental: not yet tested in this app.' });

  test('Install on an experimental row asks in the page first and installs nothing yet', async (t) => {
    clock(t);
    const { ui, bridge } = await render({ entries: [XP] });
    await press(ui, 'm-x', 'Install');
    assert.deepStrictEqual(bridge.asked('install'), []);
    assert.match(cardText(ui, 'm-x'), /Experimental: this model has not been tested in this app/);
    assert.deepStrictEqual(buttons(ui, 'm-x'), ['Install experimental model', 'Not now']);
  });

  test('Not now closes the confirm and still installs nothing', async (t) => {
    clock(t);
    const { ui, bridge } = await render({ entries: [XP] });
    await press(ui, 'm-x', 'Install');
    await press(ui, 'm-x', 'Not now');
    assert.deepStrictEqual(bridge.asked('install'), []);
    assert.deepStrictEqual(buttons(ui, 'm-x'), ['Install', 'Install and use']);
  });

  test('confirming installs once; Install and use carries its intent through the confirm', async (t) => {
    clock(t);
    const entries = [XP, row('m-cur', { state: 'installed', selected: true })];
    const { ui, bridge, page } = await render({
      entries,
      handlers: { install: async () => { entries[0] = { ...entries[0], state: 'installed' }; return { success: true, data: { state: 'installed' } }; } },
    });
    await press(ui, 'm-x', 'Install and use');
    assert.deepStrictEqual(bridge.asked('install'), []);
    assert.deepStrictEqual(page.asked('engine:switch-model'), []);
    await press(ui, 'm-x', 'Install experimental model');
    assert.deepStrictEqual(bridge.asked('install'), [['m-x', 'int8']]);
    assert.deepStrictEqual(page.asked('engine:switch-model'), [['m-x']]);
  });

  test('a normal row installs with no confirm, and the confirm never uses window.confirm', async (t) => {
    clock(t);
    const { ui, bridge } = await render({ entries: [row('m-a')] });
    await press(ui, 'm-a', 'Install');
    assert.strictEqual(bridge.asked('install').length, 1);
    // render() makes window.confirm throw; reaching here means it was not called.
    assert.ok(view.needsExperimentalConfirm({ status: 'experimental' }, 'install'));
    assert.ok(!view.needsExperimentalConfirm({ status: 'experimental' }, 'retry'));
    assert.ok(!view.needsExperimentalConfirm({ status: 'ready' }, 'install'));
  });
});

describe('model picker: server group and endpoint fields', () => {
  test('with no server rows the group says how to get some, and Set server address opens the fields', async (t) => {
    clock(t);
    const { ui } = await render({ entries: [CPU] });
    assert.match(ui.text(), /Enter a server address above and press Test Connection to list its models\./);
    assert.strictEqual(ui.all((n) => n.tag === 'input').length, 0);
    await ui.click(ui.button('Set server address'));
    assert.ok(ui.all((n) => n.tag === 'input').length >= 2);
    await ui.click(ui.button('Hide server address'));
    assert.strictEqual(ui.all((n) => n.tag === 'input').length, 0);
  });

  test('a server row has Use only, and no install or remove', async (t) => {
    clock(t);
    const { ui } = await render({ entries: [SERVER] });
    assert.deepStrictEqual(buttons(ui, 'srv-one'), ['Use']);
  });

  test('Test Connection refreshes the catalog so a new server list appears', async (t) => {
    clock(t);
    const entries = [CPU];
    const { ui, bridge } = await render({
      entries,
      ipc: { 'cloud:get-config': () => ({ endpointUrl: 'http://srv', selectedModel: 'srv-one' }), 'cloud:configure': () => ({ success: true }), 'cloud:test-connection': () => ({ success: true }) },
    });
    entries.push(SERVER);
    await ui.click(ui.button('Test Connection'));
    await settle();
    assert.ok(bridge.asked('catalog').length >= 2);
    assert.ok(hasCard(ui, 'srv-one'));
  });
});

describe('model catalog view: pure logic', () => {
  test('normalizeCatalog accepts an array or a wrapped list, and drops rows without an id', () => {
    assert.strictEqual(view.normalizeCatalog([{ id: 'a' }, { label: 'no id' }, null]).length, 1);
    assert.strictEqual(view.normalizeCatalog({ models: [{ id: 'a' }] }).length, 1);
    assert.deepStrictEqual(view.normalizeCatalog(undefined), []);
  });

  test('measured and licence lines show only what is present', () => {
    const [none] = view.normalizeCatalog([{ id: 'a', measured: { wer: null, s: undefined }, licence: {} }]);
    assert.strictEqual(none.measuredLine, null);
    assert.strictEqual(none.licence, null);
    assert.strictEqual(view.licenceLine(null), null);
  });

  test('the state chip says Downloading N% and rounds', () => {
    const [e] = view.normalizeCatalog([{ id: 'a', group: 'cpu', state: 'downloading', progress: { pct: 46.6 } }]);
    assert.strictEqual(view.chipFor(e).label, 'Downloading 47%');
  });

  test('reply helpers read both the flat and the wrapped shapes', () => {
    assert.ok(view.installSucceeded({ success: true, data: { state: 'installed' } }));
    assert.ok(view.installSucceeded({ success: true }));
    assert.ok(!view.installSucceeded({ success: true, data: { success: false } }));
    assert.ok(view.installAcknowledged({ success: true, data: { state: 'queued' } }));
    assert.ok(view.replyCancelled({ data: { code: 'CANCELLED' } }));
    assert.strictEqual(view.replyError({ data: { error: 'inner' } }, 'x'), 'inner');
    assert.strictEqual(view.freedByReply({ freedBytes: 5 }), 5);
  });
});

describe('model picker: reads what main really sends', () => {
  test('the shipped catalog (real model-ipc, real registry) groups, chips and offers actions sensibly', async (t) => {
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

    // Every unavailable registry row is behind the collapsed list, none in a group.
    const unavailable = rows.filter((r) => r.status === 'unavailable');
    assert.ok(unavailable.length > 0);
    assert.match(ui.text(), new RegExp(`Not available in this version \\(${unavailable.length}\\)`));
    for (const r of unavailable) assert.ok(!hasCard(ui, r.id), r.id);

    // The bundled, selected model: Selected, Installed, nothing to install or remove, no "0.0 MB".
    assert.match(cardText(ui, bundled.id), /Selected/);
    assert.match(cardText(ui, bundled.id), /Installed/);
    assert.deepStrictEqual(buttons(ui, bundled.id), []);
    assert.doesNotMatch(ui.text(), /0\.0 MB/);

    // Every experimental row is installable only behind the confirm.
    for (const r of rows.filter((x) => x.status === 'experimental')) {
      assert.deepStrictEqual(buttons(ui, r.id), ['Install', 'Install and use'], r.id);
      assert.match(cardText(ui, r.id), /Experimental/);
      assert.ok(cardText(ui, r.id).includes(r.statusReason), 'the registry reason, verbatim');
      assert.ok(cardText(ui, r.id).includes(r.licence.spdx));
    }

    // The server list: its own group, Use only.
    assert.deepStrictEqual(buttons(ui, 'srv-real-shape'), ['Use']);
    assert.ok(ui.text().indexOf('Server (URL)') < ui.text().indexOf('Server Real Shape'));
    fs.rmSync(root, { recursive: true, force: true });
  });

  test('sizes of zero are not shown, a retired row hides until something is on disk, an unreachable server says so', () => {
    const [a] = view.normalizeCatalog([{ id: 'a', group: 'local', sizes: { downloadBytes: 0, diskBytes: 0 } }]);
    assert.strictEqual(a.downloadBytes, null);
    assert.strictEqual(a.diskBytes, null);
    const [gone] = view.normalizeCatalog([{ id: 'r', group: 'local', status: 'retired', state: 'not-installed' }]);
    const [kept] = view.normalizeCatalog([{ id: 'r', group: 'local', status: 'retired', state: 'installed' }]);
    assert.strictEqual(view.groupCatalog([gone, kept]).unavailable.length, 1);
    assert.deepStrictEqual(view.actionsFor(gone), []);
    assert.deepStrictEqual(view.actionsFor(kept).map((x) => x.id), ['use', 'verify', 'remove']);
    const [srv] = view.normalizeCatalog([{ id: 's', group: 'remote', reachable: false, selected: true }]);
    assert.strictEqual(srv.error, 'Server not reachable');
  });
});

describe('model picker: download source', () => {
  test('a card says where its files download from', async (t) => {
    clock(t);
    const { ui } = await render({ entries: [
      row('m-mirror', { source: 'mirror' }),
      row('m-hf', { source: 'huggingface' }),
      row('m-old'),
      row('srv-s', { group: 'server', state: 'installed', source: 'mirror', sizes: null, licence: null, requires: null }),
    ] });
    assert.match(cardText(ui, 'm-mirror'), /Downloads from: GitHub mirror/);
    assert.match(cardText(ui, 'm-hf'), /Downloads from: Hugging Face \(pinned revision\)/);
    assert.doesNotMatch(cardText(ui, 'm-old'), /Downloads from/);
    assert.doesNotMatch(cardText(ui, 'srv-s'), /Downloads from/);
  });

  test('source none: Install buttons are disabled with the reason, and pressing them installs nothing', async (t) => {
    clock(t);
    const { ui, bridge } = await render({ entries: [row('m-none', { source: 'none' })] });
    assert.deepStrictEqual(buttons(ui, 'm-none'), ['Install', 'Install and use']);
    const disabled = ui.all((n) => n.tag === 'button' && n.props?.disabled === true, card(ui, 'm-none'));
    assert.strictEqual(disabled.length, 2);
    assert.match(cardText(ui, 'm-none'), /not mirrored yet/);
    await press(ui, 'm-none', 'Install');
    assert.deepStrictEqual(bridge.asked('install'), []);
  });

  test('source none does not disable Use on an installed copy', async (t) => {
    clock(t);
    const { ui } = await render({ entries: [row('m-have', { source: 'none', state: 'installed' }), row('m-cur', { state: 'installed', selected: true })] });
    assert.ok(ui.all((n) => n.tag === 'button' && ui.text(n) === 'Use' && !n.props?.disabled, card(ui, 'm-have')).length === 1);
  });
});
