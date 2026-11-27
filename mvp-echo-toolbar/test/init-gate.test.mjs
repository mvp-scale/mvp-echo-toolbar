/**
 * CW-01 / CW-07 — the init retry bound lives inside the single-flighted init.
 *
 * Before: a failed init reported not-ready, main rebroadcast, and the
 * engine:state handler re-inited with no check (91,920 inits in 1.5s).
 */
import { test, describe } from 'node:test';
import assert from 'node:assert';
import { FakeWorker, stubBrowserStorage } from '../testkit/fake-worker.mjs';

stubBrowserStorage();

const { createBoundedInit } = await import('../app/renderer/app/init-gate.ts');
const D = await import('../app/renderer/app/deadlines.ts');
const { InferenceOrchestrator, AlreadyLoadingError } = await import(
  '../app/renderer/app/webgpu/inference-orchestrator.ts'
);

function fakeClock() {
  let t = 1_000_000;
  let id = 0;
  const timers = new Map();
  return {
    now: () => t,
    setTimeout: (fn, ms) => { timers.set(++id, { at: t + ms, fn }); return id; },
    clearTimeout: (h) => { timers.delete(h); },
    pending: () => timers.size,
    async advance(ms) {
      const end = t + ms;
      for (;;) {
        const due = [...timers].filter(([, v]) => v.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        t = due[1].at;
        due[1].fn();
        await settle();
      }
      t = end;
      await settle();
    },
  };
}
const settle = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)); };

/** A gate around an attempt that fails until `state.ok` is set. */
function makeGate(extra = {}) {
  const clock = fakeClock();
  const state = { ok: false, ready: false, attempts: 0, resets: 0, selected: true, log: [] };
  const gate = createBoundedInit({
    attempt: async () => {
      state.attempts += 1;
      if (!state.ok) throw new Error('Failed to fetch');
      state.ready = true;
    },
    isBusy: () => state.ready,
    shouldRetry: () => state.selected,
    resetResourceBudget: () => { state.resets += 1; },
    onAttempt: (info) => state.log.push(info),
    clock,
    ...extra,
  });
  return { gate, clock, state };
}

describe('CW-01 — the failure -> broadcast -> init loop terminates', () => {
  test('real orchestrator + loopback that ALWAYS rebroadcasts stays bounded', async () => {
    const clock = fakeClock();
    const MAX_TURNS = 200; // the test cannot hang even if the bound is broken
    let turns = 0;
    let attempts = 0;
    const orch = new InferenceOrchestrator(() => {
      const w = new FakeWorker();
      w.onPost = (msg) => {
        if (msg.type === 'init') queueMicrotask(() => w.emit({ type: 'error', message: 'Failed to fetch' }));
      };
      return w;
    }, { now: clock.now });
    const broadcast = () => {
      if (turns++ >= MAX_TURNS) return;
      setImmediate(() => { if (!orch.isReady()) gate.init(); });
    };
    const gate = createBoundedInit({
      attempt: async () => {
        attempts += 1;
        try { await orch.initialize('wasm'); } finally { broadcast(); }
      },
      isBusy: () => orch.isReady() || orch.isLoading(),
      shouldRetry: () => true,
      resetResourceBudget: () => orch.resetFailures(),
      isNotAFailure: (e) => e instanceof AlreadyLoadingError,
      clock,
    });
    const origError = console.error;
    console.error = () => {};
    try {
      gate.init();
      await settle();
      for (let i = 0; i < 50; i++) await settle();
      assert.strictEqual(attempts, 1, `a failure must not trigger the next attempt (got ${attempts})`);
      await clock.advance(60 * 60_000);
      assert.strictEqual(attempts, D.INIT_MAX_STRIKES);
      assert.ok(turns < MAX_TURNS, 'the loop must end on its own');
      assert.strictEqual(clock.pending(), 0, 'no perpetual timer');
    } finally {
      console.error = origError;
    }
  });
});

describe('CW-01 — backoff and strikes', () => {
  test('backoff retries grow exponentially, then stop', async () => {
    const { gate, clock, state } = makeGate();
    await gate.init();
    await clock.advance(D.INIT_BACKOFF_BASE_MS - 1);
    assert.strictEqual(state.attempts, 1);
    await clock.advance(1);
    assert.strictEqual(state.attempts, 2);
    await clock.advance(D.INIT_BACKOFF_BASE_MS * D.INIT_BACKOFF_FACTOR - 1);
    assert.strictEqual(state.attempts, 2);
    await clock.advance(1);
    assert.strictEqual(state.attempts, 3);
    await clock.advance(D.INIT_STRIKE_COOLDOWN_MS * 3);
    assert.strictEqual(state.attempts, 3);
    assert.strictEqual(clock.pending(), 0);
  });

  test('automatic triggers are refused inside the backoff window', async () => {
    const { gate, state } = makeGate();
    await gate.init();
    for (let i = 0; i < 100; i++) await gate.init();
    assert.strictEqual(state.attempts, 1);
  });

  test('a transient failure recovers through the backoff retry', async () => {
    const { gate, clock, state } = makeGate();
    await gate.init();
    state.ok = true;
    await clock.advance(D.INIT_BACKOFF_BASE_MS);
    assert.strictEqual(state.ready, true);
    assert.strictEqual(clock.pending(), 0);
  });

  test('the backoff retry is skipped once the selection moved away', async () => {
    const { gate, clock, state } = makeGate();
    await gate.init();
    state.selected = false;
    await clock.advance(60 * 60_000);
    assert.strictEqual(state.attempts, 1);
  });

  test('a duplicate-init error is not a strike and schedules nothing', async () => {
    class Dup extends Error {}
    let n = 0;
    const { gate, clock } = makeGate({
      attempt: async () => { n += 1; throw new Dup(); },
      isNotAFailure: (e) => e instanceof Dup,
    });
    for (let i = 0; i < 5; i++) await gate.init();
    assert.strictEqual(n, 5);
    assert.strictEqual(clock.pending(), 0);
  });

  test('each real attempt is counted for the session', async () => {
    const { gate, clock, state } = makeGate();
    await gate.init();
    await gate.init(); // refused: not a real attempt
    await clock.advance(60 * 60_000);
    assert.deepStrictEqual(state.log.map((l) => l.n), [1, 2, 3]);
    assert.deepStrictEqual(state.log.map((l) => l.trigger), ['auto', 'retry', 'retry']);
  });

  test('a never-settling attempt bounded by withDeadline releases single-flight', async () => {
    const clock = fakeClock();
    let n = 0;
    const gate = createBoundedInit({
      attempt: async () => { n += 1; await D.withDeadline(new Promise(() => {}), 1000, 'stub', { clock }); },
      isBusy: () => false,
      shouldRetry: () => true,
      clock,
    });
    gate.init();
    await clock.advance(1000);
    await clock.advance(D.INIT_BACKOFF_BASE_MS);
    assert.strictEqual(n, 2);
    gate.cancelRetry();
  });
});

describe('CW-07 — there is a way back after three strikes', () => {
  async function exhausted() {
    const g = makeGate();
    await g.gate.init();
    await g.clock.advance(60_000);
    assert.strictEqual(g.state.attempts, 3);
    return g;
  }

  test('a hotkey press after the user cooldown gets exactly one attempt', async () => {
    const { gate, clock, state } = await exhausted();
    await gate.userRetry();
    assert.strictEqual(state.attempts, 4);
    await gate.userRetry(); // inside the cooldown
    assert.strictEqual(state.attempts, 4);
    assert.strictEqual(clock.pending(), 0, 'one attempt, not a fresh chain');
    await clock.advance(D.INIT_USER_RETRY_COOLDOWN_MS);
    await gate.userRetry();
    assert.strictEqual(state.attempts, 5);
    assert.ok(state.resets >= 2, 'the orchestrator budget must be reopened too');
  });

  test('strikes decay after the cooldown', async () => {
    const { gate, clock, state } = await exhausted();
    await gate.init();
    assert.strictEqual(state.attempts, 3);
    await clock.advance(D.INIT_STRIKE_COOLDOWN_MS);
    await gate.init();
    assert.strictEqual(state.attempts, 4);
    gate.cancelRetry();
  });

  test('re-selecting the engine (userSelectSeq) resets; unrelated broadcasts do not', async () => {
    const { gate, state } = await exhausted();
    const rec = { engine: 'webgpu', modelId: 'm' };
    gate.observeSelection(rec);                       // baseline
    gate.observeSelection({ ...rec });                // absent = unchanged
    await gate.init();
    assert.strictEqual(state.attempts, 3);
    gate.observeSelection({ ...rec, userSelectSeq: 1 });
    await gate.init();
    assert.strictEqual(state.attempts, 4);
    gate.cancelRetry();
    gate.observeSelection({ ...rec });                // absent again
    gate.observeSelection({ ...rec, userSelectSeq: 1 });
    await gate.init();
    assert.strictEqual(state.attempts, 4, 'same seq is not a new selection');
  });

  test('a first-seen seq is a baseline; a model change resets', async () => {
    const { gate, state } = await exhausted();
    gate.observeSelection({ engine: 'webgpu', modelId: 'm', userSelectSeq: 7 });
    await gate.init();
    assert.strictEqual(state.attempts, 3);
    gate.observeSelection({ engine: 'webgpu', modelId: 'other', userSelectSeq: 7 });
    await gate.init();
    assert.strictEqual(state.attempts, 4);
    gate.cancelRetry();
  });
});
