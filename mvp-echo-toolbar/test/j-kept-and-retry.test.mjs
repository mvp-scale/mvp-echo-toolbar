/** Drift audit 7 and 8 — which recording is kept, and what a refused retry says. */
import { test, describe } from 'node:test';
import assert from 'node:assert';

const m = await import('../app/renderer/app/recording-job.ts');

const job = () => ({ plan: { mode: 'webm', modelId: 'gpu-english' }, language: 'en', durationSec: 5, mutedMs: 0, webm: new Uint8Array([1]) });

function rig() {
  const kept = m.createKeptRecording({ onChange: () => {} });
  const run = (j, { copy = true, transcribe = true } = {}) => m.runRecordingJob(j, {
    kept,
    isStale: () => false,
    isOrchestratorReady: () => true,
    transcribePcm: async () => ({ text: 'x' }),
    processAudio: async () => (transcribe ? { success: true, text: 'words' } : { success: false, error: 'no' }),
    copyToClipboard: async () => ({ success: copy }),
    onTimeout: () => {},
  });
  return { kept, run };
}

describe('7 - the kept recording that is the only copy', () => {
  test('a later failed clipboard copy does not evict an earlier failed transcription', async () => {
    const { kept, run } = rig();
    const lost = job();
    await run(lost, { transcribe: false });
    assert.strictEqual((await run(job(), { copy: false })).status, 'copy-failed');
    assert.strictEqual(kept.get(), lost);
    kept.clear();
  });

  test('with nothing held, a failed copy still keeps its audio', async () => {
    const { kept, run } = rig();
    const only = job();
    await run(only, { copy: false });
    assert.strictEqual(kept.get(), only);
    kept.clear();
  });

  test('anything newer replaces audio whose text was already produced', async () => {
    const { kept, run } = rig();
    await run(job(), { copy: false });
    const second = job();
    await run(second, { copy: false });
    assert.strictEqual(kept.get(), second);
    await run(job(), { copy: false });
    const failed = job();
    await run(failed, { transcribe: false });
    assert.strictEqual(kept.get(), failed);
    kept.clear();
  });

  test('once its own retry yields text, it no longer outranks a newer failed copy', async () => {
    const { kept, run } = rig();
    const first = job();
    await run(first, { transcribe: false });
    await run(first, { copy: false }); // the retry
    const next = job();
    await run(next, { copy: false });
    assert.strictEqual(kept.get(), next);
    kept.clear();
  });
});

const signals = await import('../app/renderer/app/state-signal.ts');
const { createBoundedInit } = await import('../app/renderer/app/init-gate.ts');

describe('8 - a refused retry says only what is true', () => {
  const gpu = { engine: 'webgpu', status: 'failed', gpu: 'ok' };

  test('an unusable GPU is not "loading", whatever else is going on', () => {
    for (const state of [{ ...gpu, status: 'unusable', gpu: 'unusable' }, { ...gpu, status: 'unusable' }, { ...gpu, gpu: 'unusable' }]) {
      for (const loading of [false, true]) {
        const s = signals.retryRefusal(state, loading);
        assert.deepStrictEqual([s.tray, s.detail, s.cue], ['unavailable', 'Cannot retry: GPU unavailable', 'refused']);
      }
    }
  });

  test('cooldown: nothing is loading, so it does not say so', () => {
    for (const status of ['failed', 'loading', 'unknown']) {
      const s = signals.retryRefusal({ ...gpu, status }, false);
      assert.strictEqual(s.detail, 'GPU model not loaded: wait a few seconds, then retry');
    }
  });

  test('a real load or download still says it is loading', () => {
    assert.match(signals.retryRefusal(gpu, true).detail, /Loading the GPU model/);
    assert.match(signals.retryRefusal({ ...gpu, status: 'downloading' }, false).detail, /Loading the GPU model/);
  });

  test('another engine selected: switch back', () => {
    assert.strictEqual(signals.retryRefusal({ engine: 'local' }, false).detail, 'Switch back to GPU to retry');
  });

  test('the gate says at once whether a retry really started an attempt', async () => {
    let now = 0;
    let fail;
    const gate = createBoundedInit({
      attempt: () => new Promise((_, reject) => { fail = reject; }),
      isBusy: () => false,
      shouldRetry: () => false,
      clock: { now: () => now, setTimeout: () => 1, clearTimeout: () => {} },
    });
    assert.strictEqual(gate.isAttempting(), false);
    const first = gate.userRetry();
    assert.strictEqual(gate.isAttempting(), true);
    fail(new Error('x'));
    await first;
    assert.strictEqual(gate.isAttempting(), false);
    now = 1000; // inside the user-retry cooldown
    void gate.userRetry();
    assert.strictEqual(gate.isAttempting(), false);
  });
});

// ── Retry goes to the model now in use (switching plan R4, work item 5) ──

const { routeRetry } = await import('../app/renderer/app/capture-plan.ts');

describe('9 - a kept recording retries on the model now in use', () => {
  const webm = (modelId) => ({ plan: { modelId }, webm: new Uint8Array([1]) });
  const pcm = (modelId) => ({ plan: { modelId }, pcm: new Float32Array(4) });
  const now = (engine, modelId) => ({ engine, modelId });

  test('a CPU recording whose model is no longer the selected CPU model goes to the selected one', () => {
    const r = routeRetry(webm('local-broken'), now('local', 'local-fast'));
    assert.deepStrictEqual([r.modelId, r.rerouted, r.from], ['local-fast', true, 'local-broken']);
  });

  test('a server model the user moved off goes to the current server model', () => {
    assert.strictEqual(routeRetry(webm('srv-a'), now('remote', 'srv-b')).modelId, 'srv-b');
  });

  test('the model still in use keeps its recording as planned', () => {
    const r = routeRetry(webm('local-fast'), now('local', 'local-fast'));
    assert.deepStrictEqual([r.modelId, r.rerouted], ['local-fast', false]);
  });

  test('a GPU recording goes to the GPU model that is loaded, else the selected one', () => {
    assert.strictEqual(routeRetry(pcm('webgpu-a'), now('webgpu', 'webgpu-b'), 'webgpu-b').modelId, 'webgpu-b');
    assert.strictEqual(routeRetry(pcm('webgpu-a'), now('webgpu', 'webgpu-b'), null).modelId, 'webgpu-b');
    assert.strictEqual(routeRetry(pcm('webgpu-a'), now('webgpu', 'webgpu-a'), 'webgpu-a').rerouted, false);
  });

  test('raw PCM goes to the CPU model now in use (it takes raw PCM)', () => {
    assert.strictEqual(routeRetry(pcm('webgpu-a'), now('local', 'local-fast')).modelId, 'local-fast');
  });

  test('audio that the current engine cannot take is not rerouted (raw PCM stays off a server, webm stays off the GPU)', () => {
    assert.strictEqual(routeRetry(pcm('webgpu-a'), now('remote', 'srv-b')).rerouted, false);
    assert.strictEqual(routeRetry(webm('local-x'), now('webgpu', 'webgpu-a'), 'webgpu-a').rerouted, false);
  });

  test('no state: nothing changes', () => {
    assert.strictEqual(routeRetry(webm('local-x'), null).rerouted, false);
  });

  test('replace() swaps the held recording without resetting its life or the retry flag', () => {
    const flips = [];
    const kept = m.createKeptRecording({ onChange: (a) => flips.push(a) });
    const first = job();
    kept.keep(first);
    const second = { ...first, plan: { modelId: 'other' } };
    kept.replace(second);
    assert.strictEqual(kept.get(), second);
    assert.deepStrictEqual(flips, [true]);
    kept.clear();
    kept.replace(second); // nothing held: nothing to replace
    assert.strictEqual(kept.get(), null);
  });
});
