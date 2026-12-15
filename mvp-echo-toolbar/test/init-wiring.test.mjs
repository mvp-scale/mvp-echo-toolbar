/**
 * CaptureApp's init decisions, and the rule that a model store failure is a visible
 * failed state with its reason: a timeout is retried in the store, nothing is ever
 * answered with a silent download from the hub (only --no-model-store asks for it).
 */
import { test, describe } from 'node:test';
import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const { initOnEngineState, initOnHotkey, resolveLoadSpec, createLoadRequests, createModelVerdicts } = await import('../app/renderer/app/init-wiring.ts');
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
  test('attemptInit is reachable only through the gate and the load requests', () => {
    assert.deepStrictEqual(captureApp.match(/.*\battemptInit\b.*/g).map((l) => l.trim()),
      ['const attemptInit = useCallback(async (requested?: string) => {', 'attempt: attemptInit,', 'attempt: attemptInit,']);
  });

  test('state, hotkey and store fallback go through init-wiring', () => {
    assert.match(captureApp, /initOnEngineState\(initGate, state, /);
    assert.match(captureApp, /initOnHotkey\(initGate, engineStateRef\.current, /);
    assert.match(captureApp, /spec = await resolveLoadSpec\(/);
    assert.match(captureApp, /encoderQuant = carried/, 'the quantisation main answered with replaces the probed one');
    assert.doesNotMatch(captureApp, /resolveStoreUrls/);
    assert.doesNotMatch(captureApp, /userRetry|observeSelection/);
  });
});

describe('model store answer', () => {
  const ok = (extra = {}) => ({ success: true, urls: { encoderUrl: 'e' }, filenames: { encoder: 'n' }, ...extra });

  test("main's spec is used as it is", async () => {
    const spec = { modelId: 'm', loader: 'some-loader', urls: { encoderUrl: 'e' }, filenames: { encoder: 'n', decoder: 'd' }, loaderOptions: { a: 1 } };
    assert.strictEqual(await resolveLoadSpec(async () => ({ success: true, spec })), spec);
  });

  test('the older urls + filenames reply becomes a spec for the model asked about', async () => {
    const spec = await resolveLoadSpec(async () => ok(), { modelId: 'm', variant: 'fp16' });
    assert.deepStrictEqual(spec, {
      modelId: 'm', loader: 'parakeet-js', variant: 'fp16',
      urls: { encoderUrl: 'e' }, filenames: { encoder: 'n' }, loaderOptions: {},
    });
  });

  test('a renderer deadline is rethrown', async () => {
    await assert.rejects(resolveLoadSpec(async () => { throw new DeadlineError('model:ensure', 5); }), DeadlineError);
  });

  test('--no-model-store (storeEnabled:false) is the only way to no spec, and asks nothing of main', async () => {
    let asked = 0;
    assert.strictEqual(await resolveLoadSpec(async () => { asked++; return ok(); }, { storeEnabled: false }), undefined);
    assert.strictEqual(asked, 0);
  });

  test('a non-transient failure THROWS with the reason, it does not fall back to the hub', async () => {
    for (const request of [
      async () => main.ensureFailure(new Error('HTTP 404')),
      async () => { throw new Error('ipc broke'); },
      () => undefined,
      async () => ({ success: true }),
    ]) {
      const error = await resolveLoadSpec(request).then(() => null, (e) => e);
      assert.ok(error, 'must not resolve (a resolved value would load from the hub)');
      assert.strictEqual(error.name, 'LoadError');
      assert.strictEqual(error.phase, 'fetch');
      assert.strictEqual(describeFailure(error).kind, 'transport');
      assert.ok(error.message.length > 0);
    }
  });

  test("the reason main gave reaches the failure message", async () => {
    const error = await resolveLoadSpec(async () => main.ensureFailure(new Error('HTTP 404'))).catch((e) => e);
    assert.match(error.message, /HTTP 404/);
  });

  test('a loader that cannot run the model is phase loader, with its code, kind unknown', async () => {
    for (const code of ['loader-unavailable', 'model-unavailable']) {
      const error = await resolveLoadSpec(async () => ({ success: false, error: 'unavailable: nope', code })).catch((e) => e);
      assert.strictEqual(error.phase, 'loader');
      assert.strictEqual(error.code, code);
      assert.strictEqual(describeFailure(error).kind, 'unknown');
    }
    const damaged = await resolveLoadSpec(async () => ({ success: false, error: 'bad files', code: 'damaged' })).catch((e) => e);
    assert.strictEqual(damaged.phase, 'fetch');
    assert.strictEqual(damaged.code, 'damaged');
  });

  test('main marks only a deadline as transient', () => {
    assert.deepStrictEqual(main.ensureFailure(new main.DeadlineError('HEAD', 5)),
      { success: false, error: 'HEAD timed out after 5ms', transient: true });
    assert.deepStrictEqual(main.ensureFailure(new Error('HTTP 404')), { success: false, error: 'HTTP 404' });
  });

  test("main's download deadline reaches the renderer as DeadlineError, not a hub fallback", async () => {
    const reply = main.ensureFailure(new main.DeadlineError('enc: no data received, download', 5));
    await assert.rejects(resolveLoadSpec(async () => reply), (e) => {
      assert.ok(e instanceof DeadlineError);
      assert.match(e.message, /no data received, download timed out after 5ms/);
      return describeFailure(e).kind === 'transport';
    });
  });

  test('the model:ensure handler answers failures with ensureFailure', () => {
    // The handler moved from main-simple.js into model-ipc.js (WP4); either file may hold it.
    const handler = source('../app/main/main-simple.js') + source('../app/main/model-ipc.js');
    assert.match(handler, /'ModelStore: ensure failed:', err\);\s+const failure = ensureFailure\(err\);/);
    // Timeouts stay transient and uncoded; other failures add a `code` the renderer reads.
    assert.match(handler, /failure\.transient \|\| !row \? failure : \{ \.\.\.failure, code:/);
  });
});

describe('a loaded model that is no longer the selected one', () => {
  test('is released, then the selected one loads', async () => {
    const calls = [];
    const gate = { observeSelection() {}, init: async () => { calls.push('init'); } };
    initOnEngineState(gate, gpu, true, () => calls.push('report'), () => { calls.push('release'); return true; });
    await settle();
    assert.deepStrictEqual(calls, ['release', 'init']);
  });

  test('a ready model that is still the selection is left alone (and reported if the record forgot)', async () => {
    const calls = [];
    const gate = { observeSelection() {}, init: async () => { calls.push('init'); } };
    initOnEngineState(gate, { ...gpu, status: 'loading' }, true, () => calls.push('report'), () => false);
    assert.deepStrictEqual(calls, ['report']);
  });

  test('S3: a stale model that could not be released (busy) is not reported ready for the new selection', async () => {
    const calls = [];
    const gate = { observeSelection() {}, init: async () => { calls.push('init'); } };
    initOnEngineState(gate, { ...gpu, status: 'loading' }, true, () => calls.push('report'), () => false, () => true);
    await settle();
    assert.deepStrictEqual(calls, [], 'no ready claim, no second init: it is reconciled when idle');
  });

  test('nothing is released for another engine or an unloaded orchestrator', async () => {
    const calls = [];
    const gate = { observeSelection() {}, init: async () => { calls.push('init'); } };
    const release = () => { calls.push('release'); return true; };
    initOnEngineState(gate, { ...gpu, engine: 'local' }, true, undefined, release);
    initOnEngineState(gate, gpu, false, undefined, release);
    await settle();
    assert.deepStrictEqual(calls, ['init']); // only the not-ready GPU case inits
  });
});

describe('CaptureApp reports the model with every readiness and failure', () => {
  test('model-ready carries {ready, modelId}', () => {
    assert.match(captureApp, /'webgpu:model-ready', \{ ready, \.\.\.\(modelId \? \{ modelId \} : \{\}\) \}/);
  });
  test('the hub is never a fallback in CaptureApp', () => {
    assert.doesNotMatch(captureApp, /falling back to hub|getParakeetModel|fromHub/);
  });
});

// ── webgpu:load {modelId, jobId} (switching plan, work item 5) ──

/** A rig around createLoadRequests: a fake orchestrator whose loads the test releases. */
function loadRig({ loaded = null, busy = false } = {}) {
  const r = { loaded, loadingId: null, busy, replies: [], attempts: [], disposed: 0, resets: 0, waiting: [] };
  const reqs = createLoadRequests({
    loadedModelId: () => r.loaded,
    isLoading: () => r.loadingId !== null,
    loadingModelId: () => r.loadingId,
    isBusy: () => r.busy,
    dispose: () => {
      r.disposed++;
      r.loaded = null;
      const w = r.waiting.pop();
      r.loadingId = null;
      if (w) w.reject(Object.assign(new Error('cancelled'), { cancelled: true }));
    },
    resetBudget: () => { r.resets++; },
    // What attemptInit does: report ready on success, failed on failure, ready:false when cancelled.
    attempt: (id) => new Promise((resolve, reject) => {
      r.attempts.push(id);
      r.loadingId = id;
      const w = {
        resolve: () => { r.loadingId = null; r.loaded = id; r.replies.push({ ready: true, modelId: id }); resolve(); },
        fail: (message) => { r.loadingId = null; r.replies.push({ failed: true, modelId: id, message }); reject(new Error(message)); },
        reject: (e) => { r.replies.push({ ready: false, modelId: id }); reject(e); },
      };
      r.waiting.push(w);
      r.last = w;
    }),
    reportReady: () => { r.replies.push({ ready: true, modelId: r.loaded, immediate: true }); },
    reportFailed: (modelId, failure) => { r.replies.push({ failed: true, modelId, message: failure.message, code: failure.code }); },
  });
  return Object.assign(r, { reqs });
}

describe('webgpu:load: load exactly the requested model', () => {
  test('a model that is already loaded answers ready at once, with no new load', async () => {
    const r = loadRig({ loaded: 'A' });
    await r.reqs.request({ modelId: 'A', jobId: 1 });
    assert.deepStrictEqual(r.replies, [{ ready: true, modelId: 'A', immediate: true }]);
    assert.deepStrictEqual([r.attempts, r.disposed], [[], 0]);
  });

  test('another model loaded: the loaded one is released, then the requested one loads and answers ready', async () => {
    const r = loadRig({ loaded: 'A' });
    const done = r.reqs.request({ modelId: 'B', jobId: 1 });
    await settle();
    assert.strictEqual(r.disposed, 1);
    assert.deepStrictEqual(r.attempts, ['B']);
    r.last.resolve();
    await done;
    assert.deepStrictEqual(r.replies, [{ ready: true, modelId: 'B' }]);
    assert.strictEqual(r.resets, 1, 'an explicit request starts with a fresh failure budget');
  });

  test('busy (recording, processing or live) with another model loaded: failed "busy", nothing is released or loaded', async () => {
    const r = loadRig({ loaded: 'A', busy: true });
    await r.reqs.request({ modelId: 'B', jobId: 1 });
    assert.deepStrictEqual(r.replies, [{ failed: true, modelId: 'B', message: 'busy', code: 'busy' }]);
    assert.deepStrictEqual([r.attempts, r.disposed, r.loaded], [[], 0, 'A']);
    assert.strictEqual(r.reqs.wanted(), null, 'a refused request is not remembered as wanted');
  });

  test('busy but nothing is loaded (a CPU dictation is running): the load goes ahead', async () => {
    const r = loadRig({ busy: true });
    const done = r.reqs.request({ modelId: 'B', jobId: 1 });
    await settle();
    r.last.resolve();
    await done;
    assert.deepStrictEqual(r.replies, [{ ready: true, modelId: 'B' }]);
  });

  test('a busy request is still answered ready when the model it names is the loaded one', async () => {
    const r = loadRig({ loaded: 'A', busy: true });
    await r.reqs.request({ modelId: 'A', jobId: 1 });
    assert.deepStrictEqual(r.replies, [{ ready: true, modelId: 'A', immediate: true }]);
  });

  test('a failed load answers failed for that id, and never ready', async () => {
    const r = loadRig({ loaded: 'A' });
    const done = r.reqs.request({ modelId: 'B', jobId: 1 });
    await settle();
    r.last.fail('could not create session');
    await done;
    assert.deepStrictEqual(r.replies, [{ failed: true, modelId: 'B', message: 'could not create session' }]);
    assert.strictEqual(r.loaded, null);
  });

  test('GPU to GPU: after the new one fails, a request for the old id loads it again', async () => {
    const r = loadRig({ loaded: 'A' });
    const toB = r.reqs.request({ modelId: 'B', jobId: 1 });
    await settle();
    r.last.fail('out of memory');
    await toB;
    const back = r.reqs.request({ modelId: 'A', jobId: 2 });
    await settle();
    r.last.resolve();
    await back;
    assert.deepStrictEqual(r.attempts, ['B', 'A']);
    assert.strictEqual(r.loaded, 'A');
    assert.deepStrictEqual(r.replies.at(-1), { ready: true, modelId: 'A' });
  });

  test('a later request supersedes one in flight: the old id never answers ready', async () => {
    const r = loadRig();
    const first = r.reqs.request({ modelId: 'B', jobId: 1 });
    await settle();
    const second = r.reqs.request({ modelId: 'C', jobId: 2 });
    await settle();
    r.last.resolve(); // C finishes
    await Promise.all([first, second]);
    assert.deepStrictEqual(r.attempts, ['B', 'C']);
    assert.strictEqual(r.disposed, 1, 'B was cancelled by releasing it');
    assert.ok(!r.replies.some((x) => x.ready === true && x.modelId === 'B'), JSON.stringify(r.replies));
    assert.deepStrictEqual(r.replies.at(-1), { ready: true, modelId: 'C' });
    assert.strictEqual(r.reqs.wanted(), 'C');
  });

  test('the same model asked for while it is loading joins that load instead of restarting it', async () => {
    const r = loadRig();
    const first = r.reqs.request({ modelId: 'B', jobId: 1 });
    await settle();
    const again = r.reqs.request({ modelId: 'B', jobId: 1 });
    await settle();
    assert.strictEqual(r.disposed, 0);
    r.last.resolve();
    await Promise.all([first, again]);
    assert.deepStrictEqual(r.attempts, ['B']);
    assert.ok(r.replies.some((x) => x.ready === true && x.modelId === 'B'));
  });

  test('a concurrent-init collision is answered failed "busy", never swallowed', async () => {
    const r = loadRig();
    const reqs = createLoadRequests({
      loadedModelId: () => null, isLoading: () => false, loadingModelId: () => null, isBusy: () => false,
      dispose() {}, resetBudget() {}, reportReady() {},
      attempt: async () => { const e = new Error('init in flight'); e.name = 'AlreadyLoadingError'; throw e; },
      reportFailed: (modelId, f) => r.replies.push({ modelId, message: f.message, code: f.code }),
    });
    await reqs.request({ modelId: 'B' });
    assert.deepStrictEqual(r.replies, [{ modelId: 'B', message: 'busy', code: 'busy' }]);
  });

  test('a request with no model id is ignored', async () => {
    const r = loadRig();
    await r.reqs.request({});
    await r.reqs.request(null);
    assert.deepStrictEqual([r.replies, r.attempts], [[], []]);
  });

  test('isActive is true from the request until it ends, so no other init starts under it', async () => {
    const r = loadRig();
    assert.strictEqual(r.reqs.isActive(), false);
    const done = r.reqs.request({ modelId: 'B' });
    assert.strictEqual(r.reqs.isActive(), true);
    await settle();
    r.last.fail('x');
    await done;
    assert.strictEqual(r.reqs.isActive(), false);
  });
});

describe('a model loaded for a request is not "stale" until the selection moves elsewhere', () => {
  test('the wanted id survives broadcasts that still name the old active model, and the commit to it', () => {
    const r = loadRig();
    void r.reqs.request({ modelId: 'B' });
    r.reqs.observeState({ modelId: 'A' });
    r.reqs.observeState({ modelId: 'A' });
    assert.strictEqual(r.reqs.wanted(), 'B');
    r.reqs.observeState({ modelId: 'B' });
    assert.strictEqual(r.reqs.wanted(), 'B');
  });

  test('a selection that changes to some third model forgets it (probation revert, another switch)', () => {
    const r = loadRig();
    void r.reqs.request({ modelId: 'B' });
    r.reqs.observeState({ modelId: 'A' });
    r.reqs.observeState({ modelId: 'B' });
    r.reqs.observeState({ modelId: 'A' });
    assert.strictEqual(r.reqs.wanted(), null);
  });
});

describe('the fp16 verdict is about one model', () => {
  const memory = () => { const m = new Map(); return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, v), removeItem: (k) => m.delete(k) }; };

  test('an experimental model failing fp16 twice does not make the default fall back to fp32', () => {
    const verdicts = createModelVerdicts(memory());
    assert.strictEqual(verdicts.for('experimental').noteFailure('fp16', 'capability'), false);
    assert.strictEqual(verdicts.for('experimental').noteFailure('fp16', 'capability'), true);
    assert.strictEqual(verdicts.for('experimental').isBroken(), true);
    assert.strictEqual(verdicts.for('default').isBroken(), false);
    assert.strictEqual(verdicts.for('default').noteFailure('fp16', 'capability'), false, 'its own count starts at one');
  });

  test('a model with no id shares one verdict', () => {
    const verdicts = createModelVerdicts(memory());
    assert.strictEqual(verdicts.for(undefined), verdicts.for(undefined));
  });

  test('CaptureApp keys the verdict on the model being loaded', () => {
    assert.match(captureApp, /fp16Verdicts\.for\(modelId\)\.isBroken\(\)/);
    assert.match(captureApp, /fp16Verdicts\.for\(modelId\)\.noteFailure\(/);
    assert.doesNotMatch(captureApp, /fp16Verdict\./);
  });
});
