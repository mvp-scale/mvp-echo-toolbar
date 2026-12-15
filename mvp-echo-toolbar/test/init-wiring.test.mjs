/**
 * CaptureApp's init decisions, and the rule that a timeout in the model store is
 * retried there, never answered with a second download from the hub.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const { initOnEngineState, initOnHotkey, resolveStoreUrls } = await import('../app/renderer/app/init-wiring.ts');
const { createBoundedInit } = await import('../app/renderer/app/init-gate.ts');
const { DeadlineError } = await import('../app/renderer/app/deadlines.ts');
const { describeFailure } = await import('../app/renderer/app/webgpu/failure-kind.ts');
const require = createRequire(import.meta.url);
const main = require('../app/stt/deadlines.js');

console.warn = () => {};
const source = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const captureApp = source('../app/renderer/app/CaptureApp.tsx').replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
const settle = () => new Promise((r) => setImmediate(r));
const gpu = { rev: 1, engine: 'webgpu', modelId: 'g', status: 'loading', userSelectSeq: 0 };

function failingGate() {
  const counts = { attempts: 0, now: 1_000_000 };
  const gate = createBoundedInit({
    attempt: async () => { counts.attempts += 1; throw new Error('boom'); },
    isBusy: () => false,
    shouldRetry: () => false,
    clock: { now: () => counts.now, setTimeout: () => 1, clearTimeout: () => {} },
  });
  return { gate, counts };
}

describe('engine:state', () => {
  test('rebroadcasts after a failure stay behind the retry bound', async () => {
    const { gate, counts } = failingGate();
    for (let i = 0; i < 10; i++) { initOnEngineState(gate, gpu, false); await settle(); }
    assert.strictEqual(counts.attempts, 1);
    // Past the hotkey's 15s gap each time: broadcasts still stop at 3 strikes.
    for (let i = 0; i < 10; i++) { counts.now += 21_000; initOnEngineState(gate, gpu, false); await settle(); }
    assert.strictEqual(counts.attempts, 3);
  });

  test('a new user selection reopens the budget before that same record inits', async () => {
    const { gate, counts } = failingGate();
    initOnEngineState(gate, gpu, false); await settle();
    initOnEngineState(gate, { ...gpu, userSelectSeq: 1 }, false); await settle();
    assert.strictEqual(counts.attempts, 2);
  });

  test('nothing starts for another engine or a ready orchestrator', async () => {
    const { gate, counts } = failingGate();
    initOnEngineState(gate, { ...gpu, engine: 'local', modelId: 'local-fast' }, false);
    initOnEngineState(gate, gpu, true);
    await settle();
    assert.strictEqual(counts.attempts, 0);
  });
});

describe('hotkey', () => {
  test('asks for a user retry only for an idle GPU model', () => {
    const asked = (state, ready, loading) => {
      const calls = [];
      initOnHotkey({ userRetry: () => calls.push('user') }, state,
        { isReady: () => ready, isLoading: () => loading });
      return calls.length;
    };
    assert.strictEqual(asked(gpu, false, false), 1);
    assert.strictEqual(asked(gpu, true, false), 0);
    assert.strictEqual(asked(gpu, false, true), 0);
    assert.strictEqual(asked({ ...gpu, engine: 'local' }, false, false), 0);
    assert.strictEqual(asked(null, false, false), 0);
  });
});

describe('CaptureApp uses these decisions', () => {
  test('attemptInit is reachable only through the gate', () => {
    assert.deepStrictEqual(captureApp.match(/.*\battemptInit\b.*/g).map((l) => l.trim()),
      ['const attemptInit = useCallback(async () => {', 'attempt: attemptInit,']);
  });

  test('state, hotkey and store fallback go through init-wiring', () => {
    assert.match(captureApp, /initOnEngineState\(initGate, state, /);
    assert.match(captureApp, /initOnHotkey\(initGate, engineStateRef\.current, /);
    assert.match(captureApp, /urls = await resolveStoreUrls\(/);
    assert.doesNotMatch(captureApp, /userRetry|observeSelection/);
  });
});

describe('model store failure', () => {
  test('success returns the urls with their filenames', async () => {
    const urls = await resolveStoreUrls(async () => ({ success: true, urls: { encoderUrl: 'e' }, filenames: { encoder: 'n' } }));
    assert.deepStrictEqual(urls, { encoderUrl: 'e', filenames: { encoder: 'n' } });
  });

  test('a renderer deadline is rethrown', async () => {
    await assert.rejects(resolveStoreUrls(async () => { throw new DeadlineError('model:ensure', 5); }), DeadlineError);
  });

  test('other failures still fall back to the hub', async () => {
    assert.strictEqual(await resolveStoreUrls(async () => { throw new Error('ipc broke'); }), undefined);
    assert.strictEqual(await resolveStoreUrls(async () => main.ensureFailure(new Error('HTTP 404'))), undefined);
    assert.strictEqual(await resolveStoreUrls(() => undefined), undefined);
  });

  test('main marks only a deadline as transient', () => {
    assert.deepStrictEqual(main.ensureFailure(new main.DeadlineError('HEAD', 5)),
      { success: false, error: 'HEAD timed out after 5ms', transient: true });
    assert.deepStrictEqual(main.ensureFailure(new Error('HTTP 404')), { success: false, error: 'HTTP 404' });
  });

  test("main's download deadline reaches the renderer as DeadlineError, not a hub fallback", async () => {
    const reply = main.ensureFailure(new main.DeadlineError('enc: no data received, download', 5));
    await assert.rejects(resolveStoreUrls(async () => reply), (e) => {
      assert.ok(e instanceof DeadlineError);
      assert.match(e.message, /no data received, download timed out after 5ms/);
      return describeFailure(e).kind === 'transport';
    });
  });

  test('the model:ensure handler answers failures with ensureFailure', () => {
    assert.match(source('../app/main/main-simple.js'), /'ModelStore: ensure failed:', err\);\s+return ensureFailure\(err\);/);
  });
});
