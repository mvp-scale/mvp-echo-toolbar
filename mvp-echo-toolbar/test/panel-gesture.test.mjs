/** The live panel's drag state machine, wheel accumulator and small pure rules. */
import { test } from 'node:test';
import assert from 'node:assert';
const { createDrag, createRest, createWheel, atEnd, clampLevel } = await import('../app/renderer/app/panel/panel-gesture.ts');

function rig() {
  const sent = [];
  const frames = new Map();
  let id = 0;
  const drag = createDrag((t) => sent.push(t), (fn) => { frames.set(++id, fn); return id; }, (n) => frames.delete(n));
  const frame = () => { for (const [n, fn] of [...frames]) { frames.delete(n); fn(); } };
  return { sent, frames, drag, frame };
}

test('a press with button 0 starts, moves are one per frame, release ends once', () => {
  const { sent, drag, frame } = rig();
  assert.strictEqual(drag.down(0), true);
  drag.move(1);
  drag.move(1);
  drag.move(1);
  assert.deepStrictEqual(sent, ['drag-start']);
  frame();
  assert.deepStrictEqual(sent, ['drag-start', 'drag-move']);
  drag.move(1);
  frame();
  drag.end(); // pointerup
  drag.end(); // lostpointercapture follows
  assert.deepStrictEqual(sent, ['drag-start', 'drag-move', 'drag-move', 'drag-end']);
});

test('a move still waiting for its frame is sent before the end, and never after it', () => {
  const { sent, drag, frame, frames } = rig();
  drag.down(0);
  drag.move(1);
  drag.end();
  frame();
  assert.strictEqual(frames.size, 0);
  assert.deepStrictEqual(sent, ['drag-start', 'drag-move', 'drag-end']);
});

test('a move with no button ends it; other buttons neither start nor move', () => {
  const { sent, drag, frame } = rig();
  assert.strictEqual(drag.down(2), false);
  drag.move(1);
  drag.move(0);
  drag.end();
  frame();
  assert.deepStrictEqual(sent, []);
  drag.down(0);
  drag.move(2);
  frame();
  drag.move(0);
  drag.move(0);
  assert.deepStrictEqual(sent, ['drag-start', 'drag-end']);
});

test('a second press during a drag is ignored', () => {
  const { sent, drag } = rig();
  drag.down(0);
  assert.strictEqual(drag.down(0), false);
  assert.deepStrictEqual(sent, ['drag-start']);
});

test('a wheel notch is one step at once: up is bigger, down is smaller', () => {
  const wheel = createWheel();
  assert.strictEqual(wheel(-100, 0), 'bigger');
  assert.strictEqual(wheel(120, 10), 'smaller');
  assert.strictEqual(wheel(0, 20), null);
});

test('small touchpad deltas add up to 100, and are forgotten after 300 ms', () => {
  const wheel = createWheel();
  assert.strictEqual(wheel(-40, 0), null);
  assert.strictEqual(wheel(-40, 100), null);
  assert.strictEqual(wheel(-40, 200), 'bigger');
  assert.strictEqual(wheel(60, 300), null);
  assert.strictEqual(wheel(60, 700), null, 'the first 60 expired');
  assert.strictEqual(wheel(60, 800), 'smaller');
});

test('at the end means within 8 px of it', () => {
  assert.strictEqual(atEnd({ scrollHeight: 200, clientHeight: 80, scrollTop: 112 }), true);
  assert.strictEqual(atEnd({ scrollHeight: 200, clientHeight: 80, scrollTop: 111 }), false);
  assert.strictEqual(atEnd({ scrollHeight: 60, clientHeight: 80, scrollTop: 0 }), true);
});

test('a level is kept in 0..1', () => {
  assert.deepStrictEqual([-1, 0, 0.4, 1, 7, NaN, undefined].map(clampLevel), [0, 0, 0.4, 1, 1, 0, 0]);
});

test('rest: only a pointer that stays put for half a second, once; not one passing, not with a button down', () => {
  let timers = new Map(); let id = 0; let fired = 0;
  const rest = createRest(() => { fired++; }, (fn, ms) => { assert.strictEqual(ms, 500); timers.set(++id, fn); return id; }, (n) => timers.delete(n));
  const due = () => { const t = [...timers.values()]; timers = new Map(); t.forEach((f) => f()); };
  rest.move(10, 10, 0); rest.move(60, 10, 0); assert.strictEqual(timers.size, 1); rest.leave(); due(); assert.strictEqual(fired, 0);
  rest.move(10, 10, 0); rest.move(11, 11, 0); due(); assert.strictEqual(fired, 1);
  rest.move(11, 10, 0); due(); assert.strictEqual(fired, 1, 'a trembling hand does not repeat it');
  rest.move(40, 10, 0); rest.move(40, 10, 1); due(); assert.strictEqual(fired, 1);
});
