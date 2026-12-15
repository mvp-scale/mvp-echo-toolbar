/** Area C — classification by pipeline phase, and what the renderer may do about it. */
import { test, describe } from 'node:test';
import assert from 'node:assert';
import { FakeWorker, stubBrowserStorage } from '../testkit/fake-worker.mjs';

const store = stubBrowserStorage();

const { LoadError, classifyFailure, describeFailure, loadInPhases } =
  await import('../app/renderer/app/webgpu/failure-kind.ts');
const { createFp16Verdict } =
  await import('../app/renderer/app/webgpu/fp16-verdict.ts');
const { DeadlineError, INIT_MAX_STRIKES } = await import('../app/renderer/app/deadlines.ts');
const { InferenceOrchestrator } = await import('../app/renderer/app/webgpu/inference-orchestrator.ts');
const { commitModelCache, prepareModelCache } = await import('../app/renderer/app/webgpu/model-cache.ts');
const { createBoundedInit } = await import('../app/renderer/app/init-gate.ts');
const { initOnEngineState, releaseIfUnwanted, handleModelLost } =
  await import('../app/renderer/app/init-wiring.ts');
const { planCapture } = await import('../app/renderer/app/capture-plan.ts');
const { statusLabel } = await import('../app/renderer/app/engine-status-label.ts');

const settle = async () => { for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r)); };
const quiet = async (fn) => {
  const { error, warn, log, info } = console;
  Object.assign(console, { error() {}, warn() {}, log() {}, info() {} });
  try { return await fn(); } finally { Object.assign(console, { error, warn, log, info }); }
};

describe('classification is by phase, never by message text', () => {
  const rows = [
    ['prepare', false, false, 'transport'],
    ['fetch', false, false, 'transport'],
    ['fetch', true, false, 'transport'],
    ['session-create', false, false, 'unknown'],
    ['session-create', true, false, 'capability'],
    ['warmup', true, false, 'capability'],
    ['warmup', false, false, 'unknown'],
    ['warmup', true, true, 'transport'],
    ['device', true, false, 'unknown'],
    ['worker', true, false, 'unknown'],
    ['cancelled', false, false, 'cancelled'],
  ];
  for (const [phase, bytesVerified, timedOut, kind] of rows) {
    test(`${phase} verified=${bytesVerified} timedOut=${timedOut} -> ${kind}`, () => {
      assert.strictEqual(classifyFailure({ phase, bytesVerified, timedOut }), kind);
    });
  }

  test('a message full of shader words decides nothing', () => {
    assert.strictEqual(describeFailure(new Error('shader-f16 WGSL compile unsupported')).kind, 'unknown');
    assert.strictEqual(describeFailure(new LoadError('shader compile', 'fetch')).kind, 'transport');
    assert.strictEqual(describeFailure(new DeadlineError('x', 1)).kind, 'transport');
  });

  test('loadInPhases tags where it threw; only warmup has verified bytes', async () => {
    const boom = async () => { throw new Error('boom'); };
    const ok = async () => ({});
    for (const [steps, phase, verified] of [
      [{ fetch: boom, createSession: ok, warmup: ok }, 'fetch', false],
      [{ fetch: ok, createSession: boom, warmup: ok }, 'session-create', false],
      [{ createSession: ok, warmup: boom }, 'warmup', true],
    ]) {
      await assert.rejects(loadInPhases(steps), (e) => e.phase === phase && e.bytesVerified === verified);
    }
  });
});

describe('fp16 verdict', () => {
  test('only two consecutive capability failures condemn it', () => {
    const v = createFp16Verdict();
    for (const kind of ['transport', 'unknown', 'cancelled', 'transport']) assert.strictEqual(v.noteFailure('fp16', kind), false);
    v.noteFailure('fp16', 'capability');
    v.noteFailure('fp16', 'transport');
    v.noteFailure('fp16', 'capability');
    assert.strictEqual(v.isBroken(), false);
    assert.strictEqual(v.noteFailure('fp16', 'capability'), true);
    assert.strictEqual(v.isBroken(), true);
  });

  test('an fp32 failure says nothing about fp16', () => {
    const v = createFp16Verdict();
    v.noteFailure('fp32', 'capability');
    v.noteFailure('fp32', 'capability');
    assert.strictEqual(v.isBroken(), false);
  });

  test('an fp16 success clears it', () => {
    const v = createFp16Verdict();
    v.noteFailure('fp16', 'capability');
    v.noteFailure('fp16', 'capability');
    v.noteSuccess('fp16');
    assert.strictEqual(v.isBroken(), false);
  });
});

function orchestrator() {
  const workers = [];
  const orch = new InferenceOrchestrator(() => { const w = new FakeWorker(); workers.push(w); return w; });
  const load = async (reply = { type: 'ready' }, quant = 'fp16') => {
    const p = orch.initialize('webgpu-hybrid', undefined, quant);
    p.catch(() => {});
    await settle();
    workers.at(-1).emit(reply);
    return p;
  };
  return { orch, workers, load, worker: () => workers.at(-1) };
}

describe('the orchestrator carries the phase through', () => {
  test("a worker error keeps the worker's phase", () => quiet(async () => {
    const { load } = orchestrator();
    await assert.rejects(load({ type: 'error', message: 'x', phase: 'warmup', bytesVerified: true }),
      (e) => describeFailure(e).kind === 'capability');
  }));

  test('dispose during init is cancelled; a silent worker is transport', () => quiet(async () => {
    const a = orchestrator();
    const p = a.orch.initialize('wasm');
    p.catch(() => {});
    await settle();
    a.orch.dispose();
    await assert.rejects(p, (e) => describeFailure(e).kind === 'cancelled');

    const silent = new InferenceOrchestrator(() => new FakeWorker(), { initStallMs: 10 });
    await assert.rejects(silent.initialize('wasm'), (e) => describeFailure(e).kind === 'transport');
  }));

  test('CW-06: device loss while ready is reported once; loss during init is not', () => quiet(async () => {
    const { orch, load, worker } = orchestrator();
    const lost = [];
    orch.onLost = (r) => lost.push(r);
    await load();
    const w = worker();
    w.emit({ type: 'device-lost' });
    w.emitForced({ type: 'device-lost' });
    assert.strictEqual(lost.length, 1);

    const p = orch.initialize('wasm');
    p.catch(() => {});
    await settle();
    worker().emit({ type: 'device-lost' });
    await assert.rejects(p, (e) => describeFailure(e).phase === 'device');
    assert.strictEqual(lost.length, 1);
  }));

  test('two consecutive device failures mark the worker unhealthy; a success between resets', () => quiet(async () => {
    const { orch, load, worker } = orchestrator();
    let lost = 0;
    orch.onLost = () => lost++;
    await load();
    const run = async (reply) => {
      const p = orch.transcribe(new Float32Array(8));
      worker().emit(reply);
      await p.catch(() => {});
    };
    const err = { type: 'error', message: 'x', phase: 'device' };
    await run(err);
    await run({ type: 'transcription-result', text: 'a', processingTime: 1 });
    await run(err);
    assert.strictEqual(orch.isReady(), true);
    await run(err);
    assert.strictEqual(orch.isReady(), false);
    assert.strictEqual(lost, 1);
  }));
});

describe('the IndexedDB cache is pruned only after a load', () => {
  const KEYS = [
    'hf-ysdede/parakeet-tdt-0.6b-v2-onnx-main--encoder-model.fp16.onnx',
    'hf-ysdede/parakeet-tdt-0.6b-v2-onnx-main--encoder-model.onnx',
    'hf-ysdede/parakeet-tdt-0.6b-v2-onnx-main--encoder-model.onnx.data',
    'hf-ysdede/parakeet-tdt-0.6b-v2-onnx-main--vocab.txt',
  ];
  function fakeIdb() {
    const keys = new Set(KEYS);
    const request = (result) => { const r = { result }; queueMicrotask(() => r.onsuccess?.()); return r; };
    const objectStore = {
      getAllKeys: () => request([...keys]),
      delete: (k) => { keys.delete(k); return request(); },
      clear: () => { keys.clear(); return request(); },
    };
    const db = { transaction: () => ({ objectStore: () => objectStore }), close() {} };
    globalThis.indexedDB = { open: () => request(db) };
    return keys;
  }

  test('preparing for another variant deletes nothing', () => quiet(async () => {
    store.clear();
    store.set('mvp-echo:cache-version', 'model:parakeet-tdt-0.6b-v2:fp16:1');
    const keys = fakeIdb();
    try {
      await prepareModelCache('fp32');
      assert.strictEqual(keys.size, 4);
    } finally { delete globalThis.indexedDB; }
  }));

  test('a failed load deletes nothing, and neither does a loaded fp32', () => quiet(async () => {
    store.clear();
    store.set('mvp-echo:cache-version', 'model:parakeet-tdt-0.6b-v2:fp16:1');
    const keys = fakeIdb();
    try {
      const { load } = orchestrator();
      await load({ type: 'error', message: 'x', phase: 'fetch' }, 'fp16').catch(() => {});
      await settle();
      assert.strictEqual(keys.size, 4);
      await load({ type: 'ready' }, 'fp32');
      await settle();
      assert.deepStrictEqual([...keys], KEYS);
    } finally { delete globalThis.indexedDB; }
  }));

  test('a loaded fp16 removes only the fp32 files', () => quiet(async () => {
    const keys = fakeIdb();
    try {
      await commitModelCache('fp16');
      assert.deepStrictEqual([...keys], [KEYS[0], KEYS[3]]);
    } finally { delete globalThis.indexedDB; }
  }));
});

describe('repeated losses cannot reload without limit', () => {
  test('the gate allows a few reloads, then reports failed and stops', async () => {
    let attempts = 0;
    const clock = { t: 0, now: () => clock.t, setTimeout: () => 1, clearTimeout() {} };
    const gate = createBoundedInit({ attempt: async () => { attempts++; }, isBusy: () => false, shouldRetry: () => true, clock });
    const failed = [];
    for (let i = 0; i < 20; i++) {
      clock.t += 1000;
      handleModelLost(gate, { reportReadiness() {}, reportFailed: (f) => failed.push(f) }, { engine: 'webgpu' });
      await gate.init(); // the broadcast that follows the report
      await settle();
    }
    assert.ok(attempts <= INIT_MAX_STRIKES + 1, `${attempts} reloads`);
    assert.ok(failed.length > 0 && failed[0].phase === 'device' && failed[0].kind === 'unknown');
    clock.t += 20_000;
    const before = attempts;
    await gate.userRetry();
    assert.strictEqual(attempts, before + 1, 'a hotkey press is still a way out');
  });
});

describe('wiring', () => {
  const rec = (extra) => ({ rev: 1, engine: 'webgpu', modelId: 'webgpu-parakeet-0.6b', status: 'unknown', gpu: 'usable', reason: null, ...extra });
  const gate = { observeSelection() {}, init: async () => {} };

  test('a warm orchestrator tells a record that forgot it (switch away and back)', () => {
    let reports = 0;
    initOnEngineState(gate, rec(), true, () => reports++);
    initOnEngineState(gate, rec({ status: 'ready' }), true, () => reports++);
    initOnEngineState(gate, rec(), false, () => reports++);
    assert.strictEqual(reports, 1);
  });

  test('CW-10: a model that finishes after the user left the GPU is released', () => {
    let released = 0;
    releaseIfUnwanted({ engine: 'webgpu' }, () => released++);
    releaseIfUnwanted({ engine: 'local' }, () => released++);
    releaseIfUnwanted(null, () => released++);
    assert.strictEqual(released, 1);
  });

  for (const kind of ['transport', 'capability', 'unknown']) {
    test(`failed (${kind}) blocks as an error, says how to get out, and is not "loading"`, () => {
      const state = rec({ status: 'failed', failure: { kind, phase: 'x' } });
      const plan = planCapture(state, {});
      assert.strictEqual(plan.blockedKind, 'error');
      assert.match(plan.reason, /retry/i);
      assert.match(plan.reason, /CPU/);
      const label = statusLabel(state);
      assert.strictEqual(label.tone, 'error');
      assert.match(label.label, /retry/i);
      assert.doesNotMatch(plan.reason + label.label, /still loading|ready shortly/i);
    });
  }
});

describe('CW-01 stays closed with the failed status', () => {
  for (const failedState of [true, false]) {
    test(`failures cannot feed their own retries (failed state ${failedState ? 'on' : 'off'})`, async () => {
      const S = (await import('../app/stt/engine-state.js')).default;
      const GPU = 'webgpu-parakeet-0.6b';
      let state = { ...S.createState({ engine: 'webgpu', modelId: GPU }), status: 'loading' };
      let attempts = 0;
      const timers = [];
      const clock = { t: 0, now: () => clock.t, setTimeout: (fn, ms) => timers.push({ fn, ms }), clearTimeout() {} };
      let gate;
      // main: apply, and broadcast only a visible change
      const apply = (next) => {
        if (S.sameVisibleState(state, next)) return;
        state = next;
        initOnEngineState(gate, state, false);
      };
      gate = createBoundedInit({
        clock,
        isBusy: () => false,
        shouldRetry: () => true,
        attempt: async () => {
          attempts++;
          assert.ok(attempts < 20, 'unbounded');
          if (state.status === 'failed') apply(S.applyModelReady(state, false));
          await null;
          apply(failedState
            ? S.applyModelFailed(state, { modelId: GPU, kind: attempts % 2 ? 'transport' : 'unknown', phase: 'fetch' })
            : S.applyModelReady(state, false));
          throw new Error('offline');
        },
      });
      await gate.init();
      await settle();
      while (timers.length) {
        const timer = timers.shift();
        clock.t += timer.ms;
        timer.fn();
        await settle();
      }
      assert.strictEqual(attempts, INIT_MAX_STRIKES);
      assert.strictEqual(state.status, failedState ? 'failed' : 'loading');
    });
  }
});
