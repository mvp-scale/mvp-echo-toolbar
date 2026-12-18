/** app/main/notices.js: tray state first, then a toast, then a tray balloon when the toast does not work. */
const { test, describe } = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const { createNotices } = require('../app/main/notices');
const TrayManager = require('../app/main/tray-manager');
const { STATES } = require('../app/main/tray-manager');

function rig({ supported = true, throwOn } = {}) {
  const order = []; const toasts = []; const logs = [];
  class Notification extends EventEmitter {
    static isSupported() { return supported; }
    constructor(o) { super(); if (throwOn === 'new') throw new Error('no toast'); this.o = o; toasts.push(this); }
    show() { if (throwOn === 'show') throw new Error('no show'); order.push('toast'); }
  }
  const notices = createNotices({
    getNotification: () => Notification,
    showState: (t) => order.push(`state:${t}`),
    balloon: (b) => order.push(`balloon:${b.title}:${b.content}`),
    log: (l) => logs.push(l),
  });
  return { notices, order, toasts, logs };
}

describe('notices', () => {
  test('state first, then the toast; no balloon when the toast works', () => {
    const r = rig();
    r.notices.notify('MVP-Echo', 'lost');
    assert.deepStrictEqual(r.order, ['state:lost', 'toast']);
    assert.deepStrictEqual(r.toasts[0].o, { title: 'MVP-Echo', body: 'lost' });
  });

  test('a failed toast falls back to a balloon, once', () => {
    const r = rig();
    r.notices.notify('T', 'B');
    r.toasts[0].emit('failed', {}, 'no shortcut');
    r.toasts[0].emit('failed', {}, 'again');
    assert.deepStrictEqual(r.order, ['state:B', 'toast', 'balloon:T:B']);
    assert.match(r.logs.join('\n'), /no shortcut/);
  });

  for (const [name, opts] of [['unsupported', { supported: false }], ['a throwing constructor', { throwOn: 'new' }], ['a throwing show()', { throwOn: 'show' }]]) {
    test(`${name} goes straight to the balloon`, () => {
      const r = rig(opts);
      r.notices.notify('T', 'B');
      assert.deepStrictEqual(r.order, ['state:B', 'balloon:T:B']);
    });
  }

  test('nothing here ever throws', () => {
    const n = createNotices({
      getNotification: () => { throw new Error('x'); },
      showState: () => { throw new Error('tray gone'); },
      balloon: () => { throw new Error('no balloon'); },
      log: () => {},
    });
    assert.doesNotThrow(() => n.notify('T', 'B'));
  });
});

describe('tray notice', () => {
  function fakeTray() {
    const mgr = new TrayManager();
    const calls = { tooltip: [], balloon: [], menus: 0 };
    mgr.tray = { setImage() {}, setToolTip: (t) => calls.tooltip.push(t), displayBalloon: (o) => calls.balloon.push(o) };
    mgr.updateContextMenu = () => { calls.menus++; };
    for (const name of Object.keys(STATES)) mgr.iconCache[name] = `icon:${name}`;
    mgr.setState('ready');
    return { mgr, calls, tooltip: () => calls.tooltip.at(-1) };
  }

  test('the tooltip carries the notice until the state moves on; the menu until the next recording', () => {
    const { mgr, calls, tooltip } = fakeTray();
    mgr.setState('error', 'Something specific');
    mgr.setNotice('Live typing paused.');
    assert.strictEqual(tooltip(), 'MVP-Echo - Live typing paused.');
    assert.strictEqual(calls.menus, 1);
    mgr.setState('ready');
    assert.strictEqual(tooltip(), STATES.ready.tooltip);
    assert.strictEqual(mgr.notice, 'Live typing paused.');
    mgr.setState('recording');
    assert.strictEqual(mgr.notice, null);
    assert.strictEqual(calls.menus, 2);
  });

  test('balloon() uses the Windows tray balloon when there is one', () => {
    const { mgr, calls } = fakeTray();
    mgr.balloon({ title: 'T', content: 'B' });
    assert.deepStrictEqual(calls.balloon, [{ title: 'T', content: 'B', iconType: 'warning' }]);
    delete mgr.tray.displayBalloon;
    assert.doesNotThrow(() => mgr.balloon({ title: 'T', content: 'B' }));
  });
});
