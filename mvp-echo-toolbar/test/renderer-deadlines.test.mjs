/**
 * MP-03 / CW-08 (renderer side) — no await before the worker may pend forever,
 * and a timeout means "unknown, retry later", never a capability verdict.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert';
import { FakeWorker, stubBrowserStorage } from '../testkit/fake-worker.mjs';

const store = stubBrowserStorage();

const D = await import('../app/renderer/app/deadlines.ts');
const { probeBackend } = await import('../app/renderer/app/webgpu/backend-probe.ts');
const { prepareModelCache, CACHE_KEYS } = await import('../app/renderer/app/webgpu/model-cache.ts');
const { InferenceOrchestrator } = await import('../app/renderer/app/webgpu/inference-orchestrator.ts');

const never = () => new Promise(() => {});
const settle = async () => { for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r)); };

describe('withDeadline', () => {
  test('rejects a never-resolving promise with a DeadlineError', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const p = D.withDeadline(never(), 1000, 'thing');
    const check = assert.rejects(p, (e) => e instanceof D.DeadlineError && /thing timed out/.test(e.message));
    t.mock.timers.tick(1000);
    await check;
  });

  test('activity rearms the deadline (silence, not total time) and unsubscribes', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const signal = D.createActivitySignal();
    let failed = false;
    const p = D.withDeadline(never(), 1000, 'ensure', { activity: signal });
    p.catch(() => { failed = true; });
    for (let i = 0; i < 10; i++) { t.mock.timers.tick(900); signal.ping(); }
    await settle();
    assert.strictEqual(failed, false, '9s of steady progress against a 1s window');
    t.mock.timers.tick(1000);
    await assert.rejects(p, D.DeadlineError);
    assert.strictEqual(signal.size(), 0);
  });

  test('passes a value or rejection through', async () => {
    assert.strictEqual(await D.withDeadline(Promise.resolve(5), 1000, 'x'), 5);
    await assert.rejects(D.withDeadline(Promise.reject(new Error('boom')), 1000, 'x'), /boom/);
  });
});

describe('fp16 classifier', () => {
  test('a DeadlineError is transport whatever its text says', () => {
    const e = new D.DeadlineError('x', 1);
    e.message = 'zzz';
    assert.strictEqual(D.isTransportFailure(e), true);
  });
  test('the existing text rules are unchanged', () => {
    assert.strictEqual(D.isTransportFailure(new Error('Failed to fetch')), true);
    assert.strictEqual(D.isTransportFailure(new Error('Worker sent nothing for 5ms')), true);
    assert.strictEqual(D.isTransportFailure(new Error('shader compile failed')), false);
  });
});

describe('backend probe', () => {
  const adapter = (f16) => ({ features: { has: () => f16 } });
  test('a hung requestAdapter rejects; it never degrades to wasm or fp32', async () => {
    await assert.rejects(probeBackend({ requestAdapter: never }, { deadlineMs: 20 }), D.DeadlineError);
  });
  test('capability answers are unchanged', async () => {
    const ask = (a, fp16Broken = false) => probeBackend({ requestAdapter: async () => a }, { fp16Broken });
    assert.deepStrictEqual(await ask(adapter(true)), { backend: 'webgpu-hybrid', encoderQuant: 'fp16' });
    assert.deepStrictEqual(await ask(adapter(true), true), { backend: 'webgpu-hybrid', encoderQuant: 'fp32' });
    assert.deepStrictEqual(await ask(null), { backend: 'wasm', encoderQuant: 'fp32' });
    assert.deepStrictEqual(await probeBackend(undefined), { backend: 'wasm', encoderQuant: 'fp32' });
    assert.deepStrictEqual(await probeBackend({ requestAdapter: async () => { throw new Error('no'); } }),
      { backend: 'wasm', encoderQuant: 'fp32' });
  });
});

describe('model cache prep is bounded', () => {
  test('a hung storage.persist() does not block prep', async () => {
    store.clear();
    Object.defineProperty(navigator, 'storage', {
      configurable: true, value: { persisted: async () => false, persist: never },
    });
    try {
      const res = await prepareModelCache('fp32', { persistDeadlineMs: 20 });
      assert.strictEqual(res.persistent, false);
    } finally {
      delete navigator.storage;
    }
  });

  test('a hung cache clear fails init, keeps the key, and is never started twice', async () => {
    store.clear();
    store.set('mvp-echo:cache-version', CACHE_KEYS.fp32);
    let opens = 0;
    globalThis.indexedDB = { open: () => { opens += 1; return {}; } };
    let workers = 0;
    const orch = new InferenceOrchestrator(() => { workers += 1; return new FakeWorker(); }, { cachePrepDeadlineMs: 20 });
    const origError = console.error;
    console.error = () => {};
    try {
      for (let i = 0; i < 2; i++) {
        await assert.rejects(orch.initialize('webgpu-hybrid', undefined, 'fp16'), D.DeadlineError);
        assert.strictEqual(orch.isLoading(), false);
      }
      assert.strictEqual(workers, 0, 'no worker may write while a clear is still pending');
      assert.strictEqual(opens, 1, 'the retry joins the pending clear');
      assert.strictEqual(store.get('mvp-echo:cache-version'), CACHE_KEYS.fp32);
    } finally {
      console.error = origError;
      delete globalThis.indexedDB;
    }
  });
});

describe('Phase 0 — t_load', () => {
  const capture = async (fn) => {
    const lines = [];
    const orig = { info: console.info, error: console.error };
    console.info = (l) => lines.push(String(l));
    console.error = () => {};
    try { await fn(); } finally { Object.assign(console, orig); }
    return lines.filter((l) => l.startsWith('[timing] t_load '));
  };
  for (const ok of [true, false]) {
    test(`logs one line on ${ok ? 'success' : 'failure'}`, async () => {
      store.clear();
      let w;
      const orch = new InferenceOrchestrator(() => (w = new FakeWorker()));
      const lines = await capture(async () => {
        const p = orch.initialize('wasm').catch(() => {});
        await settle();
        w.emit(ok ? { type: 'ready' } : { type: 'error', message: 'bad' });
        await p;
      });
      assert.strictEqual(lines.length, 1);
      assert.match(lines[0], new RegExp(`^\\[timing\\] t_load ms=\\d+ ok=${ok} backend=wasm quant=fp32 source=hub`));
      orch.dispose();
    });
  }
});
