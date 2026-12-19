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

  test('a row with no speed stars in a mode is not listed there; an unavailable one is not listed unless it is in use', () => {
    assert.deepStrictEqual(ids(view.pickerSection(CATALOG(), 'webgpu', 'recorded', none, none).visible), ['gpu']);
    assert.deepStrictEqual(ids(view.pickerSection(CATALOG(), 'webgpu', 'live', none, none).visible), ['gpu', 'stream']);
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

describe('normalizeSelection: two choices', () => {
  test('choices and the pending mode are read', () => {
    const s = view.normalizeSelection({ rev: 1, active: { modelId: 'a' }, choices: { recorded: 'a', live: 'b' }, pending: { modelId: 'c', mode: 'live' } });
    assert.deepStrictEqual(s.choices, { recorded: 'a', live: 'b' });
    assert.deepStrictEqual(s.pending, { modelId: 'c', mode: 'live' });
    assert.strictEqual(view.normalizeSelection({ rev: 1 }).choices, null);
  });
});

describe('footerLine', () => {
  const names = [{ id: 'webgpu-a', short: 'Fluid Mini', group: 'webgpu' }, { id: 'local-b', short: 'Parakeet v2', group: 'cpu' }];
  const state = { rev: 1, engine: 'webgpu', modelId: 'webgpu-a', status: 'ready', recordedModelId: 'webgpu-a', liveModelId: 'local-b' };

  test('one line: state, the model of the chosen view (Recorded by default), where it runs', () => {
    assert.deepStrictEqual(footerLine(state, names), { text: 'Ready · Fluid Mini · GPU', tone: 'ok' });
    assert.strictEqual(footerLine(state, names, 'live').text, 'Ready · Parakeet v2 · CPU');
  });

  test('an old record without choices names the one model; a server model is its own name; no raw local id', () => {
    assert.strictEqual(footerLine({ ...state, recordedModelId: undefined, liveModelId: undefined }, names, 'live').text, 'Ready · Fluid Mini · GPU');
    assert.strictEqual(footerLine({ ...state, liveModelId: 'whisper-large' }, names, 'live').text, 'Ready · whisper-large · Server');
    assert.strictEqual(footerLine({ ...state, liveModelId: 'local-unknown' }, names, 'live').text, 'Ready · … · CPU');
  });

  test('the live view\'s CPU model waits for nothing while the GPU model loads', () => {
    assert.strictEqual(footerLine({ ...state, status: 'loading' }, names, 'live').text, 'Ready · Parakeet v2 · CPU');
    assert.strictEqual(footerLine({ ...state, status: 'loading' }, names).text, 'Loading · Fluid Mini · GPU');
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
