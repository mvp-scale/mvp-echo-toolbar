/** panel-bounds.js: where the live line goes, and how big it is. */
const { test, describe } = require('node:test');
const assert = require('node:assert');
const B = require('../app/main/panel-bounds');

const DISPLAY = { bounds: { x: 0, y: 0, width: 1920, height: 1080 }, workArea: { x: 0, y: 0, width: 1920, height: 1032 } };
const S = { area: DISPLAY.workArea, bar: B.taskbarStrip(DISPLAY) };
const LEFT = { area: { x: -1280, y: 100, width: 1280, height: 984 }, bar: null };
const rec = (o = {}) => ({ ...B.home(), w: 300, ...o });
const at = (o, spot = S) => B.place(rec(o), spot);
const put = (x, y, o = {}, spot = S) => B.settle(rec(o), x, y, spot);
const inside = (r, a) => r.x >= a.x && r.y >= a.y && r.x + r.width <= a.x + a.width && r.y + r.height <= a.y + a.height;

describe('height is lines of text, nothing else', () => {
  test('one line is 32; more lines and larger text add exactly their own height', () => {
    assert.deepStrictEqual([1, 2, 3].map((n) => B.heightOf(n, 14)), [32, 44, 64]);
    assert.strictEqual(B.heightOf(1, 28), 40);
    assert.strictEqual(at({ lines: 2 }).y + 44, 1032, 'it grows up from the taskbar line');
  });
  test('pulling the top edge goes line by line and stays on the line it is joined to', () => {
    const s = at({});
    for (const [dy, lines] of [[-3, 1], [-12, 2], [-32, 3], [-900, 6], [50, 1]]) {
      const r = B.resize(rec(), s, 't', 0, dy, S);
      assert.deepStrictEqual([r.lines, r.ay], [lines, 'end'], String(dy));
    }
  });
  test('a free line grows away from the edge that is pulled', () => {
    const free = put(500, 500); const s = B.place(free, S);
    const t = B.place(B.resize(free, s, 't', 0, -32, S), S); assert.strictEqual(t.y + t.height, 532);
    const b = B.place(B.resize(free, s, 'b', 0, 32, S), S); assert.deepStrictEqual([b.y, b.height], [500, 64]);
  });
  test('a larger text keeps the joined edge, and the near edge of a free line', () => {
    const e = B.place(B.setSize(rec(), 28, S), S); assert.strictEqual(e.y + e.height, 1032);
    const low = B.place(B.setSize(put(500, 800), 28, S), S); assert.strictEqual(low.y + low.height, 832);
    assert.strictEqual(B.place(B.setSize(put(500, 100), 28, S), S).y, 100);
  });
});

describe('place', () => {
  test('home: flush on the taskbar line, clear of notifications, on any screen', () => {
    assert.deepStrictEqual(B.place(B.home(), S), { x: 1116, y: 1000, width: 420, height: 32 });
    const l = B.place(B.home(), LEFT);
    assert.deepStrictEqual([l.y + l.height, l.x + l.width], [1084, -384]);
  });
  test('any saved place comes back onto the screen it is given', () => {
    for (const [x, y] of [[-5000, -5000], [5000, 5000]]) for (const o of [{}, { w: 5000, lines: 6, size: 28 }, { column: { w: 480, h: 5000 } }]) {
      assert.ok(inside(at({ ax: null, ay: null, x, y, ...o }), S.area));
    }
  });
  test('an auto-hiding taskbar keeps its edge free', () => {
    assert.strictEqual(at({}, { ...S, bar: null, lift: 48 }).y, 1032 - 48 - 32);
  });
  test('the taskbar strip: bottom, top, none at a side or when hidden', () => {
    assert.deepStrictEqual(S.bar, { x: 0, y: 1032, width: 1920, height: 48, edge: 'bottom' });
    assert.strictEqual(B.taskbarStrip({ bounds: DISPLAY.bounds, workArea: { x: 0, y: 48, width: 1920, height: 1032 } }).edge, 'top');
    assert.strictEqual(B.taskbarStrip({ bounds: DISPLAY.bounds, workArea: { x: 62, y: 0, width: 1858, height: 1080 } }), null);
    assert.strictEqual(B.taskbarStrip({ bounds: DISPLAY.bounds, workArea: DISPLAY.bounds }), null);
    assert.strictEqual(B.taskbarStrip({ workArea: DISPLAY.workArea }), null);
  });
});

describe('in the taskbar', () => {
  test('dropped with half a line on it: centred in it, where it was let go', () => {
    const r = put(1100, 1020);
    assert.deepStrictEqual([r.ay, B.place(r, S)], ['bar', { x: 1100, y: 1040, width: 300, height: 32 }]);
    assert.strictEqual(put(1100, 1010).ay, 'end', 'less than half: on the line above');
  });
  test('two lines fit in it, three do not; it never reaches out of the taskbar', () => {
    const r = put(1100, 1040); const s = B.place(r, S);
    const two = B.resize(r, s, 't', 0, -10, S); assert.deepStrictEqual([two.lines, B.place(two, S)], [2, { x: 1100, y: 1034, width: 300, height: 44 }]);
    assert.strictEqual(B.resize(r, s, 't', 0, -200, S).lines, 2);
    for (const size of B.SIZES) for (const lines of [1, 2, 6]) {
      const p = B.place({ ...r, lines, size }, S); assert.ok(p.y >= 1032 && p.y + p.height <= 1080, `${size} ${lines}`);
    }
    assert.strictEqual(B.place({ ...r, lines: 3, ay: 'end' }, S).height, 64, 'its three lines are kept for elsewhere');
  });
  test('it keeps clear of the tray icons, resizes at its ends, and never widens by itself', () => {
    const spot = { ...S, limit: 1650 };
    assert.strictEqual(B.place(put(1600, 1040, {}, spot), spot).x + 300, 1646);
    const r = put(1100, 1040);
    const l = B.resize(r, B.place(r, S), 'l', -100, 0, S);
    assert.deepStrictEqual([l.ay, l.w, l.x], ['bar', 400, 1000]);
    assert.strictEqual(B.grown(r, S), null);
  });
  test('when the taskbar goes it sits on the edge instead; a taskbar at the top works the same way', () => {
    assert.strictEqual(B.place(put(1100, 1040), { ...S, bar: null }).y, 1000);
    const area = { x: 0, y: 48, width: 1920, height: 1032 };
    const spot = { area, bar: B.taskbarStrip({ bounds: DISPLAY.bounds, workArea: area }) };
    assert.strictEqual(B.place(put(900, 10, {}, spot), spot).y, 8);
  });
});

describe('edges and corners', () => {
  test('within 14 px it sticks, outside it stays exactly where it was let go', () => {
    assert.deepStrictEqual([put(10, 500).ax, put(20, 500).ax], ['start', null]);
    const f = B.place(put(333, 444), S);
    assert.deepStrictEqual([f.x, f.y], [333, 444]);
    assert.strictEqual(put(1240, 995).ax, 'clock');
  });
  test('the window buttons stay free: one line slides left of them, anything taller goes under the title bar', () => {
    const one = B.place(put(1615, 3), S);
    assert.deepStrictEqual([one.x + one.width, one.y], [1920 - 150, 0]);
    const three = B.place(put(1615, 3, { lines: 3 }), S);
    assert.deepStrictEqual([three.x + three.width, three.y], [1920, 48]);
  });
  test('against a side in the middle of the screen it is a text column; pulled off it is the line it was', () => {
    const r = rec({ lines: 2 });
    const c = B.drag(r, B.place(r, S), { x: 1919, y: 500 }, 600, -500, S).land; const p = B.place(c, S);
    assert.deepStrictEqual([p.width, p.x + p.width, B.look(c, p, S).kind], [280, 1920 - 16, 'column']);
    const wider = B.resize(c, p, 'l', -60, 0, S); assert.deepStrictEqual([wider.column.w, wider.w], [340, 300]);
    const back = B.drag(wider, p, { x: 900, y: 400 }, -800, 0, S).land;
    assert.deepStrictEqual([back.column, back.w, back.lines], [null, 300, 2]);
  });
  test('either end resizes with the other fixed, from 200 to the whole screen', () => {
    const f = put(600, 400); const s = B.place(f, S);
    const l = B.resize(f, s, 'l', -120, 0, S); assert.deepStrictEqual([l.w, l.x + l.w], [420, 900]);
    assert.deepStrictEqual([B.resize(f, s, 'r', -500, 0, S).w, B.resize(f, s, 'r', 9000, 0, S).w], [200, 1320]);
  });
});

test('a resting pointer widens a narrow line away from Stop; a drag from there lands in its own size', () => {
  const g = B.grown(rec(), S);
  assert.deepStrictEqual([g.width, g.x + g.width], [420, 1536]);
  assert.strictEqual(B.grown(B.home(), S), null);
  assert.strictEqual(B.grown(put(20, 500), S), null, 'no room to the left: it stays as it is');
  const d = B.drag(rec(), g, { x: 800, y: 500 }, 0, -500, S).land;
  assert.deepStrictEqual([d.w, d.x + d.w], [300, 1536]);
});

test('where the outline is, is where it lands: every place, saved and read back', () => {
  for (const o of [{ w: 200 }, { w: 300 }, { w: 1700, lines: 2 }, { w: 560, lines: 4, size: 18 }, { column: { w: 280, h: 600 } }]) {
    for (let x = -50; x < 1950; x += 97) for (let y = -50; y < 1100; y += 61) {
      const land = put(x, y, o);
      const p = B.place(B.sanitize(JSON.parse(JSON.stringify(land))), S);
      assert.deepStrictEqual([p.x, p.y], [land.x, land.y], `${JSON.stringify(o)} at ${x},${y}`);
    }
  }
});

test('sanitize: rubbish goes home; a 3.2.17 record keeps its text size, a 3.2.18 one its place and width as one line', () => {
  for (const bad of [null, 5, [], {}, { w: 'x' }, { w: 10 }]) assert.deepStrictEqual(B.sanitize(bad), B.home());
  assert.deepStrictEqual(B.sanitize({ ax: 'end', ay: 'end', x: 1, y: 2, dir: 'up', open: true, size: 22 }), { ...B.home(), size: 22 });
  const old = B.sanitize({ ax: null, ay: 'bar', x: 15, y: 900, w: 1730, h: 92, small: { w: 300, h: 32 }, card: { w: 1730, h: 92 }, before: null, size: 14 });
  assert.deepStrictEqual([old.w, old.lines, old.ay, old.column], [1730, 1, 'bar', null]);
});

test('what the page is told', () => {
  const l = (o) => { const r = rec(o); return B.look(r, B.place(r, S), S); };
  assert.deepStrictEqual(l({}), { kind: 'line', edges: 'lrt', inBar: false, docked: true, lines: 1 });
  assert.strictEqual(l({ ax: null, ay: 'bar', x: 1100, y: 1040 }).edges, 'lrt');
  assert.strictEqual(l({ ax: 'start' }).edges, 'rt');
  assert.strictEqual(l({ ax: null, ay: null, x: 500, y: 500 }).edges, 'lrtb');
});

test('text sizes step through the list and stop at the ends; under 4 px is a click', () => {
  assert.deepStrictEqual([B.stepSize(14, 1), B.stepSize(12, -1), B.stepSize(28, 1)], [16, 12, 28]);
  assert.ok(!B.moved(2, 2)); assert.ok(B.moved(4, 0));
});
