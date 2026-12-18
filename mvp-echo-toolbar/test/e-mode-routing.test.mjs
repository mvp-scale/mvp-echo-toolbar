/**
 * Two model choices (Recorded, Live), one GPU slot. Pure routing: which model a
 * press records for, when it must swap the resident GPU model first, and where a
 * retry goes.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert';
import { createRequire } from 'node:module';

import { planCapture, routeRetry, engineOf, choiceFor } from '../app/renderer/app/capture-plan.ts';
import { swapSignal } from '../app/renderer/app/state-signal.ts';

const require = createRequire(import.meta.url);
const { engineForModel } = require('../app/stt/engine-state');

const A = 'webgpu-a';
const B = 'webgpu-b';
const CPU = 'local-fast';
const state = (over = {}) => ({
  rev: 1, engine: 'webgpu', modelId: A, status: 'ready', gpu: 'usable', reason: null,
  recordedModelId: A, liveModelId: B, ...over,
});

test('engineOf agrees with main for every id shape', () => {
  for (const id of [A, CPU, 'local-x', 'parakeet-tdt-0.6b-v2-int8', '']) assert.strictEqual(engineOf(id), engineForModel(id), id);
});

test('a record with no choices (older main) uses the resident model for both', () => {
  const s = state({ recordedModelId: undefined, liveModelId: undefined });
  assert.strictEqual(choiceFor(s, 'recorded'), A);
  assert.strictEqual(choiceFor(s, 'live'), A);
});

describe('planCapture by mode', () => {
  test('each mode names its own model; recorded is the default', () => {
    const s = state({ liveModelId: CPU });
    assert.strictEqual(planCapture(s, { orchestratorReady: true }).modelId, A);
    assert.strictEqual(planCapture(s, { orchestratorReady: true, mode: 'live' }).modelId, CPU);
  });

  test('a CPU choice records raw PCM and never waits for the GPU slot', () => {
    const p = planCapture(state({ recordedModelId: CPU, status: 'loading' }), { orchestratorReady: false });
    assert.deepStrictEqual([p.engine, p.modelId, p.mode, p.blocked, p.swapTo], ['local', CPU, 'raw-pcm', false, undefined]);
  });

  test('a resident CPU record also records raw PCM', () => {
    const s = state({ engine: 'local', modelId: CPU, recordedModelId: CPU, liveModelId: CPU, status: 'unknown' });
    assert.strictEqual(planCapture(s).mode, 'raw-pcm');
  });

  test('a server choice keeps webm', () => {
    const p = planCapture(state({ recordedModelId: 'srv-model' }), { orchestratorReady: true });
    assert.deepStrictEqual([p.engine, p.mode, p.blocked], ['remote', 'webm', false]);
  });

  test('a GPU choice that is not resident is refused with swapTo, even while the other model is ready', () => {
    const p = planCapture(state(), { orchestratorReady: true, mode: 'live' });
    assert.deepStrictEqual([p.blocked, p.swapTo, p.blockedKind], [true, B, 'wait']);
    assert.match(p.reason, /Switching GPU model/);
  });

  test('an unusable GPU is not swapped: it is said to be unavailable', () => {
    const p = planCapture(state({ gpu: 'unusable', status: 'unusable' }), { mode: 'live' });
    assert.deepStrictEqual([p.blocked, p.swapTo, p.blockedKind], [true, undefined, 'error']);
  });

  test('the resident GPU choice still loading is blocked without a swap', () => {
    const p = planCapture(state({ status: 'loading' }), { orchestratorReady: false });
    assert.deepStrictEqual([p.blocked, p.swapTo], [true, undefined]);
  });
});

test('the swap signal says so, with the refusal blip, and reverts by itself', () => {
  const s = swapSignal();
  assert.strictEqual(s.detail, 'Switching GPU model: not recording yet, press again shortly');
  assert.strictEqual(s.cue, 'refused');
  assert.strictEqual(s.tray, 'loading');
  assert.ok(s.flashMs > 0);
});

describe('routeRetry with two choices', () => {
  const pcm = (modelId) => ({ plan: { modelId }, pcm: new Float32Array(1) });
  const webm = (modelId) => ({ plan: { modelId }, webm: new Uint8Array([1]) });

  test('a recording for a model that is still a choice stays on it, resident or not', () => {
    const s = state({ modelId: B });
    assert.strictEqual(routeRetry(pcm(A), s, B).rerouted, false);
    assert.strictEqual(routeRetry(pcm(B), s, B).rerouted, false);
    assert.strictEqual(routeRetry(webm(CPU), state({ liveModelId: CPU }), A).rerouted, false);
  });

  test('a model that is no longer chosen goes to the Recorded choice', () => {
    const s = state({ recordedModelId: CPU, liveModelId: B, modelId: B });
    assert.strictEqual(routeRetry(pcm('webgpu-gone'), s, B).modelId, CPU);
    assert.strictEqual(routeRetry(webm('local-gone'), s, B).modelId, CPU);
  });

  test('webm still never goes to the GPU, and raw PCM never to a server', () => {
    assert.strictEqual(routeRetry(webm('local-gone'), state(), A).rerouted, false);
    const remote = state({ engine: 'remote', modelId: 'srv', recordedModelId: 'srv', liveModelId: 'srv' });
    assert.strictEqual(routeRetry(pcm(A), remote, null).rerouted, false);
  });
});
