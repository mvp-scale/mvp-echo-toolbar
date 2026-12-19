/** 3.2.9: what the tray says about a problem is also said in the popup, with what to do. */
import { test, describe } from 'node:test';
import assert from 'node:assert';
import { createRequire } from 'node:module';
import '../testkit/electron-stub.js';

const require = createRequire(import.meta.url);
const TrayManager = require('../app/main/tray-manager.js');
const { popupNotice } = require('../app/main/notice-advice.js');
const signals = await import('../app/renderer/app/state-signal.ts');
const { routeEngineWarnings } = await import('../app/renderer/app/engine-warnings.ts');

function tray() {
  const t = new TrayManager();
  t.tray = { setImage() {}, setToolTip() {}, setContextMenu() {} };
  t.getIcon = () => ({});
  t.updateContextMenu = () => {};
  const seen = [];
  t.onProblem((text) => seen.push(text));
  return { t, seen };
}

describe('tray problems reach the popup', () => {
  test('a flashed error stays until the next recording, through the revert to Ready', () => {
    const { t, seen } = tray();
    t.setState('error', 'No microphone found');
    t.setBaseline('ready');
    assert.strictEqual(t.problem, 'No microphone found');
    t.setState('recording');
    assert.strictEqual(t.problem, null);
    assert.deepStrictEqual(seen, ['No microphone found', null]);
  });

  test('a failed model is said while it lasts, and cleared when the baseline recovers', () => {
    const { t } = tray();
    t.setBaseline('failed', 'GPU model failed to load: press the hotkey to retry');
    assert.match(t.problem, /failed to load/);
    t.setBaseline('ready');
    assert.strictEqual(t.problem, null);
    t.setBaseline('unavailable');
    assert.match(t.problem, /choose CPU in Settings/);
  });

  test('a notice outlives the recovery that follows it, and goes at the next recording', () => {
    const { t, seen } = tray();
    for (const s of ['ready', 'processing', 'done', 'empty', 'loading', 'downloading']) t.setState(s, 'x');
    assert.deepStrictEqual(seen, []);
    t.setNotice('The recording was lost: the audio capture process stopped.');
    assert.match(t.problem, /recording was lost/);
    // main says the recording was lost, then rebuilds the capture window at once.
    t.setState('starting');
    t.setState('done');
    assert.match(t.problem, /recording was lost/);
    t.setState('recording');
    assert.strictEqual(t.problem, null);
  });

  test('an error from the tray goes when the app recovers (starting) or a retry succeeds (done)', () => {
    for (const next of ['starting', 'done']) {
      const { t } = tray();
      t.setState('error', TrayManager.DETAILS.captureLost);
      t.setState(next);
      assert.strictEqual(t.problem, null);
    }
  });

  test('a late-confirmed press takes its warning down', () => {
    const { t } = tray();
    t.setState('error', TrayManager.DETAILS.pressUnconfirmed);
    t.setState('recording');
    t.setState('error', TrayManager.DETAILS.pressUnconfirmed);
    t.setState('processing');
    assert.strictEqual(t.problem, null);
  });
});

describe('every error notice says what happened and what to do', () => {
  const ACTION = /press|choose|select|right-click|retry|try again|open|check|quit|reconnect|plug|unmute|close|say|switch|delete|run /i;
  const errors = [
    ...Object.values(signals.EVENT_SIGNALS), ...Object.values(signals.LIVE_SIGNALS), signals.MIC_MUTED_WAITING,
    ...['NotAllowedError', 'NotFoundError', 'NotReadableError', 'AudioInterruptedError', 'Other'].map((name) => signals.micErrorSignal({ name })),
    signals.liveStoppedSignal('the model went away'), signals.liveRefusedSignal(undefined), signals.swapRefusedSignal(undefined),
  ].filter((s) => ['error', 'failed', 'unavailable'].includes(s.tray));

  test('tray details', () => {
    assert.ok(errors.length > 15);
    for (const s of errors) {
      const text = popupNotice(s.detail);
      assert.ok(text.startsWith(s.detail), text);
      assert.match(text.slice(text.indexOf(':') + 1), ACTION, text);
    }
  });

  test('main\'s own notices', () => {
    for (const d of [...Object.values(TrayManager.DETAILS), 'The recording was lost: the audio capture process stopped.']) {
      assert.match(popupNotice(d), ACTION, d);
    }
    assert.strictEqual(popupNotice(null), null);
  });
});

describe('harmless engine warnings stay warnings in the capture window', () => {
  test('only onnxruntime warnings are moved from console.error to console.warn', () => {
    const errs = []; const warns = [];
    const error = routeEngineWarnings((...a) => errs.push(a), (...a) => warns.push(a));
    error('\u001b[0;93m2026 [W:onnxruntime:, x] nodes not assigned\u001b[m');
    error('2026 [E:onnxruntime:, x] bad');
    error('boom', new Error('x'));
    assert.strictEqual(warns.length, 1);
    assert.strictEqual(errs.length, 2);
  });
});
