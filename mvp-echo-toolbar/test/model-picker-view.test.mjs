/**
 * The toolbar card (mock-up picker-v3): which rows a mode lists, their order, the
 * Top pick, hiding, the two footer lines, and the popup height. Pure.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert';
import { row } from './model-picker-fixtures.mjs';

const view = await import('../app/renderer/app/model-catalog-view.ts');
const { footerLine } = await import('../app/renderer/app/engine-status-label.ts');
const { popupHeight, POPUP_MIN_HEIGHT } = await import('../app/renderer/app/popup-height.ts');

const r = (stars, text) => ({ stars, text });
const ratings = (ra, rs, la, ls) => ({ recorded: { accuracy: ra, speed: rs }, live: { accuracy: la, speed: ls } });
const entries = (...rows) => view.normalizeCatalog(rows);
const ids = (list) => list.map((e) => e.id);

const CATALOG = () => entries(
  row('slow', { ratings: ratings(r(2, '3.15%'), r(3, '2.4 s'), r(2, '6.4%'), r(3, '9% busy')) }),
  row('best', { ratings: ratings(r(3, '1.71%'), r(2, '7.8 s'), r(3, '3.5%'), r(3, '38% busy')) }),
  row('next', { ratings: ratings(r(3, '1.9%'), r(2, '7.7 s'), r(3, '3.1%'), r(2, '72% busy')), hiddenByDefault: true }),
  row('gone', { status: 'unavailable', ratings: null }),
  row('stream', { group: 'webgpu', ratings: ratings(r(3, '2.3%'), r(null, 'n/a -'), r(3, '2.3%'), r(2, '31% busy')) }),
  row('gpu', { group: 'webgpu', ratings: ratings(r(3, '2.31%'), r(2, '5.2 s'), r(3, '3.7%'), r(3, '27% busy')) }),
  row('srv', { group: 'server', ratings: null }),
);

describe('normalizeCatalog: ratings', () => {
  test('ratings and hiddenByDefault are read; a malformed rating is none', () => {
    const [a, b] = entries(row('a', { ratings: ratings(r(2, 'x'), r(null, 'n/a'), r(1, ''), r(9, 'y')), hiddenByDefault: true }), row('b', { ratings: 'nope' }));
    assert.deepStrictEqual(a.ratings.recorded.accuracy, { stars: 2, text: 'x' });
    assert.strictEqual(a.ratings.recorded.speed.stars, null);
    assert.strictEqual(a.ratings.live.speed.stars, 3, 'never more than three');
    assert.strictEqual(a.hiddenByDefault, true);
    assert.strictEqual(b.ratings, null);
    assert.strictEqual(b.hiddenByDefault, false);
  });
});

describe('pickerSection', () => {
  const none = new Set();
  test('one order in both modes: recorded accuracy, recorded speed, recorded error rate', () => {
    for (const mode of ['recorded', 'live']) {
      assert.deepStrictEqual(ids(view.pickerSection(CATALOG(), 'cpu', mode, none, none).visible), ['best', 'next', 'slow']);
    }
  });

  test('the same rows in both modes (no exceptions per model); an unavailable one is not listed unless it is in use', () => {
    const recorded = ids(view.pickerSection(CATALOG(), 'webgpu', 'recorded', none, none).visible);
    assert.deepStrictEqual(recorded.slice().sort(), ['gpu', 'stream']);
    assert.deepStrictEqual(ids(view.pickerSection(CATALOG(), 'webgpu', 'live', none, none).visible), recorded);
    assert.ok(ids(view.pickerSection(CATALOG(), 'cpu', 'recorded', none, new Set(['gone'])).visible).includes('gone'));
  });

  test('Top pick follows the mode: its accuracy stars, speed stars, then error rate', () => {
    assert.strictEqual(view.pickerSection(CATALOG(), 'cpu', 'recorded', none, none).top, 'best');
    const hidden = new Set(['best']);
    assert.strictEqual(view.pickerSection(CATALOG(), 'cpu', 'recorded', hidden, none).top, 'next');
    assert.strictEqual(view.pickerSection(CATALOG(), 'cpu', 'live', none, none).top, 'best');
  });

  test('hidden rows leave the list and are counted; a model in use is never hidden', () => {
    const got = view.pickerSection(CATALOG(), 'cpu', 'recorded', new Set(['next', 'slow']), new Set(['slow']));
    assert.deepStrictEqual(ids(got.visible), ['best', 'slow']);
    assert.deepStrictEqual(ids(got.hidden), ['next']);
  });

  test('hidden ids: the registry default until the user has a list of their own', () => {
    assert.deepStrictEqual([...view.hiddenIds(CATALOG(), null)], ['next']);
    assert.deepStrictEqual([...view.hiddenIds(CATALOG(), [])], []);
    assert.deepStrictEqual([...view.hiddenIds(CATALOG(), ['slow'])], ['slow']);
  });
});

describe('normalizeSelection: one selection', () => {
  test('the active model and the pending one are read; there are no per-mode choices', () => {
    const s = view.normalizeSelection({ rev: 1, active: { modelId: 'a' }, choices: { recorded: 'a', live: 'b' }, pending: { modelId: 'c', mode: 'live' } });
    assert.deepStrictEqual(s, { rev: 1, active: { modelId: 'a', engine: null }, pending: { modelId: 'c' }, jobs: {} });
  });
});

describe('footerLine', () => {
  const names = [{ id: 'webgpu-a', short: 'Fluid Mini', group: 'webgpu' }, { id: 'local-b', short: 'Parakeet v2', group: 'cpu' }];
  const state = { rev: 1, engine: 'webgpu', modelId: 'webgpu-a', status: 'ready' };

  test('always one line: state, the one selected model, where it runs', () => {
    assert.deepStrictEqual(footerLine(state, names), { text: 'Ready · Fluid Mini', tone: 'ok' });
    assert.strictEqual(footerLine({ ...state, engine: 'local', modelId: 'local-b' }, names).text, 'Ready · Parakeet v2');
  });

  test('a server model is its own name; a local id with no catalog row is never shown raw', () => {
    assert.strictEqual(footerLine({ ...state, engine: 'remote', modelId: 'whisper-large' }, names).text, 'Ready · whisper-large · External');
    const server = [{ id: 'server-parakeet-v2', label: 'Parakeet v2', group: 'server' }];
    assert.strictEqual(footerLine({ ...state, engine: 'remote', modelId: 'server-parakeet-v2' }, server).text, 'Ready · Parakeet v2 · External');
    assert.strictEqual(footerLine({ ...state, engine: 'local', modelId: 'local-unknown' }, names).text, 'Ready · …');
  });

  test('the state word follows the engine record', () => {
    assert.strictEqual(footerLine({ ...state, status: 'loading' }, names).text, 'Loading · Fluid Mini');
    assert.strictEqual(footerLine({ ...state, status: 'failed' }, names).tone, 'error');
  });

  test('there is no second argument that could make a second line: the mode never reaches it', () => {
    assert.strictEqual(footerLine.length, 2);
    assert.ok(!footerLine(state, names).text.includes('\n'));
  });

  test('no record yet: connecting, and nothing invented', () => {
    assert.deepStrictEqual(footerLine(null, names), { text: 'Connecting…', tone: 'idle' });
  });
});

describe('popupHeight', () => {
  test('the chrome around the scroll area plus the content; never under the minimum', () => {
    assert.strictEqual(popupHeight({ rootHeight: 300, bodyHeight: 232, contentHeight: 500 }), 568);
    assert.strictEqual(popupHeight({ rootHeight: 700, bodyHeight: 632, contentHeight: 100 }), POPUP_MIN_HEIGHT);
    assert.strictEqual(popupHeight(null), POPUP_MIN_HEIGHT);
  });
});
