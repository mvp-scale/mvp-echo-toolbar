/** The REAL PanelApp: what each view draws and which gestures reach main. */
import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert';
import { fakeWindow, mount, settle } from '../testkit/ui-harness.mjs';

const { default: PanelApp } = await import('../app/renderer/app/panel/PanelApp.tsx');

const VIEW = {
  session: 'live', on: true, icon: 'recording', message: '', fact: '', typed: 'hello there', rest: 'my friend', retry: false,
  target: { name: 'Notes', icon: null }, front: null, hint: null, kind: 'line', edges: 'lrt', inBar: false, docked: true, lines: 1,
  size: 14, lineHeight: 20, sizeNote: null, dark: false, stopKey: 'Ctrl+Alt+X',
};

const mounted = [];
afterEach(() => {
  while (mounted.length) mounted.pop().unmount();
  delete globalThis.document;
});

async function panel(view = VIEW, { getState } = {}) {
  const page = fakeWindow();
  const sent = [];
  const subs = { state: [], level: [] };
  const sub = (list) => (cb) => { list.push(cb); return () => list.splice(list.indexOf(cb), 1); };
  page.window.livePanel = {
    getState: getState ?? (async () => view),
    action: async (type) => { sent.push(type); },
    onState: sub(subs.state),
    onLevel: sub(subs.level),
  };
  const frames = [];
  page.window.requestAnimationFrame = (fn) => { frames.push(fn); return frames.length; };
  page.window.cancelAnimationFrame = (n) => { frames[n - 1] = null; };
  const html = new Map();
  const root = {
    dataset: {},
    addEventListener: (n, fn) => html.set(n, fn),
    removeEventListener: (n, fn) => { if (html.get(n) === fn) html.delete(n); },
  };
  globalThis.document = { documentElement: root };
  const ui = mount(PanelApp);
  mounted.push(ui);
  await settle();
  const push = async (next) => { for (const cb of subs.state) cb(next); await settle(); };
  return { ui, page, sent, subs, html, root, push, frame: () => frames.splice(0).forEach((f) => f?.()) };
}

const byClass = (ui, name) => ui.all((n) => String(n.props?.className).split(' ').includes(name));
const byId = (ui, id) => ui.all((n) => n.props?.id === id);
const one = (ui, id) => byId(ui, id)[0];
const group = (ui) => ui.one((n) => n.props.role === 'group', 'group');
const status = (ui) => ui.text(ui.one((n) => n.props.role === 'status', 'status'));
const buttons = (ui) => ui.all((n) => n.tag === 'button').map((n) => n.props.id);
const words = (ui) => ui.text(one(ui, 'p-words'));
const pressed = (over = {}) => ({
  button: 0, buttons: 1, pointerId: 1, target: { closest: () => null }, currentTarget: { setPointerCapture: () => {} }, ...over,
});

describe('PanelApp', () => {
  test('nothing is drawn before the first view, and a push is not overwritten by a late answer', async () => {
    let answer;
    const p = await panel(null, { getState: () => new Promise((r) => { answer = r; }) });
    assert.strictEqual(p.ui.all((n) => n.props?.role === 'group').length, 0);
    await p.push({ ...VIEW, typed: 'newer', rest: '' });
    answer({ ...VIEW, typed: 'older', rest: '' });
    await settle();
    assert.strictEqual(words(p.ui), 'newer');
  });

  test('live: icon, app, the words ON the line, Stop; no word is spent on the state', async () => {
    const { ui, sent, root } = await panel();
    assert.strictEqual(group(ui).props['data-icon'], 'recording');
    assert.strictEqual(root.dataset.theme, 'light');
    assert.strictEqual(words(ui), 'hello there my friend');
    assert.strictEqual(ui.text(byClass(ui, 'ten')[0]), ' my friend');
    assert.strictEqual(ui.text(one(ui, 'p-app')), 'N');
    assert.deepStrictEqual(buttons(ui), ['p-stop']);
    assert.strictEqual(ui.text(one(ui, 'p-stop')), '');
    assert.deepStrictEqual([one(ui, 'p-stop').props.title, one(ui, 'p-stop').props['aria-label']], ['Stop (Ctrl+Alt+X)', 'Stop']);
    assert.strictEqual(status(ui), 'Typing into Notes', 'a screen reader is told what the picture says');
    await ui.click(one(ui, 'p-stop'));
    assert.deepStrictEqual(sent, ['stop']);
  });

  test('an app icon is shown as given; no target, no app', async () => {
    const p = await panel({ ...VIEW, target: { name: 'Notes', icon: 'data:image/png;base64,AA' } });
    assert.strictEqual(p.ui.one((n) => n.tag === 'img', 'icon').props.src, 'data:image/png;base64,AA');
    await p.push({ ...VIEW, target: null });
    assert.strictEqual(byId(p.ui, 'p-app').length, 0);
  });

  test('a message stands where the words go', async () => {
    const { ui } = await panel({ ...VIEW, typed: '', rest: '', message: 'Starting…' });
    assert.strictEqual(words(ui), 'Starting…');
    assert.strictEqual(byClass(ui, 'p-message').length, 1);
  });

  test('recording: the clock, no app; working: nothing to press; done: the words and a way to close it', async () => {
    const rec = { ...VIEW, session: 'record', target: null, typed: '', rest: '', message: 'Listening…', fact: '0:07', stopKey: 'Ctrl+Alt+Z' };
    const p = await panel(rec);
    assert.strictEqual(p.ui.text(byClass(p.ui, 'p-fact')[0]), '0:07');
    assert.strictEqual(one(p.ui, 'p-stop').props.title, 'Stop (Ctrl+Alt+Z)');
    await p.push({ ...rec, on: false, icon: 'processing', message: 'Transcribing…' });
    assert.deepStrictEqual(buttons(p.ui), []);
    await p.push({ ...rec, on: false, icon: 'done', message: '', fact: '', typed: 'Send it today.' });
    assert.strictEqual(words(p.ui), 'Send it today.');
    await p.ui.click(one(p.ui, 'p-close'));
    assert.deepStrictEqual(p.sent, ['close']);
  });

  test('paused: the fact, and Type in only when a window is named', async () => {
    const p = await panel({ ...VIEW, icon: 'paused', fact: '5 waiting', front: { name: 'Mail' } });
    assert.strictEqual(words(p.ui), 'hello there my friend', 'the words stay on the line');
    assert.strictEqual(p.ui.text(byClass(p.ui, 'p-fact')[0]), '5 waiting');
    assert.strictEqual(p.ui.text(one(p.ui, 'p-here')), 'Type in Mail');
    assert.strictEqual(status(p.ui), 'Paused for Notes');
    await p.ui.click(one(p.ui, 'p-here'));
    assert.deepStrictEqual(p.sent, ['type-here']);
    await p.push({ ...VIEW, icon: 'paused', fact: 'Paused', front: null });
    assert.deepStrictEqual(buttons(p.ui), ['p-stop']);
  });

  test('words that could not be copied can be tried again', async () => {
    const p = await panel({ ...VIEW, on: false, icon: 'error', retry: true, fact: '9 words not copied' });
    assert.deepStrictEqual(buttons(p.ui), ['p-retry', 'p-close']);
    await p.ui.click(one(p.ui, 'p-retry'));
    assert.deepStrictEqual(p.sent, ['copy-again']);
  });

  test('the size chip resets; a hint does not; the chip wins', async () => {
    const p = await panel({ ...VIEW, hint: 'Key held, typing waits' });
    assert.strictEqual(byClass(p.ui, 'p-chip')[0].tag, 'span');
    await p.push({ ...VIEW, hint: 'Key held, typing waits', sizeNote: '16 px' });
    const chips = byClass(p.ui, 'p-chip');
    assert.deepStrictEqual(chips.map((n) => [n.tag, p.ui.text(n)]), [['button', '16 px']]);
    await p.ui.click(chips[0]);
    assert.deepStrictEqual(p.sent, ['size-reset']);
  });

  test('theme, lines and text size come from the view', async () => {
    const { ui, root } = await panel({ ...VIEW, dark: true, size: 18, lineHeight: 24, lines: 3 });
    assert.strictEqual(root.dataset.theme, 'dark');
    assert.strictEqual(group(ui).props['data-lines'], 'more');
    assert.deepStrictEqual(group(ui).props.style, { '--fs': '18px', '--lh': '24px', '--lines': 3 });
  });

  test('drag: from anywhere but a button; start, one move per frame, one end', async () => {
    const p = await panel();
    const on = () => group(p.ui).props;
    on().onPointerDown(pressed({ target: { closest: (s) => (s === 'button' ? {} : null) } }));
    on().onPointerDown(pressed({ button: 2 }));
    assert.deepStrictEqual(p.sent, []);
    let captured;
    on().onPointerDown(pressed({ pointerId: 7, currentTarget: { setPointerCapture: (id) => { captured = id; } } }));
    assert.strictEqual(captured, 7);
    on().onPointerMove(pressed());
    on().onPointerMove(pressed());
    p.frame();
    on().onPointerUp(pressed());
    on().onLostPointerCapture(pressed());
    on().onPointerCancel(pressed());
    assert.deepStrictEqual(p.sent, ['drag-start', 'drag-move', 'drag-end']);
  });

  test('a press on an edge resizes and does not also move; only the edges main allows are there', async () => {
    const p = await panel({ ...VIEW, edges: 'lt' });
    const edges = byClass(p.ui, 'edge');
    assert.deepStrictEqual(edges.map((n) => n.props['data-edge']), ['l', 't']);
    let stopped = 0;
    edges[0].props.onPointerDown(pressed({ stopPropagation: () => { stopped++; } }));
    group(p.ui).props.onPointerMove(pressed()); p.frame();
    group(p.ui).props.onPointerUp(pressed());
    assert.deepStrictEqual([p.sent, stopped], [['resize-l', 'drag-move', 'drag-end'], 1]);
  });

  test('hover on and off are sent from the document root', async () => {
    const { html, sent, ui } = await panel();
    html.get('pointerenter')();
    html.get('pointerleave')();
    assert.deepStrictEqual(sent, ['hover-on', 'hover-off']);
    ui.unmount();
    assert.strictEqual(html.size, 0);
  });

  test('Ctrl + wheel steps the size and never zooms; a plain wheel is left alone', async () => {
    const { page, sent } = await panel();
    let prevented = 0;
    const wheel = (ctrlKey, deltaY) => page.emit('wheel', { ctrlKey, deltaY, preventDefault: () => { prevented++; } });
    wheel(false, -100);
    wheel(true, -100);
    wheel(true, 100);
    wheel(true, -10);
    assert.deepStrictEqual(sent, ['bigger', 'smaller']);
    assert.strictEqual(prevented, 3);
  });

  test('every listener is removed on unmount', async () => {
    const { ui, subs, page } = await panel();
    assert.deepStrictEqual([subs.state.length, subs.level.length], [1, 1]);
    ui.unmount();
    assert.deepStrictEqual([subs.state.length, subs.level.length], [0, 0]);
    assert.deepStrictEqual([page.listeners('wheel'), page.listeners('resize')], [[], []]);
  });
});
