/**
 * The capture window with ONE selected model: the same plan for a dictation and a live press, no
 * swap, no "switching GPU model" refusal, and a retry that follows the one selection.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert';
import { createRequire } from 'node:module';

import * as plan from '../app/renderer/app/capture-plan.ts';
import * as signals from '../app/renderer/app/state-signal.ts';

const { planCapture, routeRetry, engineOf } = plan;
const { createLiveController } = await import('../app/renderer/app/live/use-live-transcribe.ts');
const require = createRequire(import.meta.url);
const { engineForModel } = require('../app/stt/engine-state');

const A = 'webgpu-a';
const CPU = 'local-fast';
const state = (over = {}) => ({ rev: 1, engine: 'webgpu', modelId: A, status: 'ready', gpu: 'usable', reason: null, ...over });

test('the swap machinery is gone from the renderer', () => {
  for (const name of ['choiceFor']) assert.strictEqual(plan[name], undefined, name);
  for (const name of ['swapSignal', 'swapRefusedSignal']) assert.strictEqual(signals[name], undefined, name);
});

test('engineOf agrees with main for every id shape', () => {
  for (const id of [A, CPU, 'local-x', 'parakeet-tdt-0.6b-v2-int8', '']) assert.strictEqual(engineOf(id), engineForModel(id), id);
});

describe('planCapture: one plan for both keys', () => {
  test('a stale record that still carries per-mode ids is planned from its one model', () => {
    const s = state({ recordedModelId: CPU, liveModelId: 'webgpu-b' });
    const p = planCapture(s, { orchestratorReady: true });
    assert.deepStrictEqual([p.modelId, p.engine, p.blocked], [A, 'webgpu', false]);
    assert.deepStrictEqual(planCapture(s, { orchestratorReady: true, mode: 'live' }), p, 'a mode changes nothing');
  });

  test('the selected GPU model still loading is blocked with the loading reason, never a switch', () => {
    const p = planCapture(state({ status: 'loading' }), { orchestratorReady: false });
    assert.deepStrictEqual([p.blocked, p.blockedKind, 'swapTo' in p], [true, 'wait', false]);
    assert.match(p.reason, /still loading/);
    assert.doesNotMatch(p.reason, /Switching/);
  });

  test('a CPU selection records raw PCM and waits for nothing; a server keeps webm; an unusable GPU says so', () => {
    assert.deepStrictEqual(planCapture(state({ engine: 'local', modelId: CPU, status: 'unknown' })).mode, 'raw-pcm');
    assert.strictEqual(planCapture(state({ engine: 'remote', modelId: 'srv' })).mode, 'webm');
    const p = planCapture(state({ gpu: 'unusable', status: 'unusable' }));
    assert.deepStrictEqual([p.blocked, p.blockedKind], [true, 'error']);
  });
});

describe('a live press with the selected GPU model not loaded', () => {
  test('is refused with the ordinary refusal; nothing swaps and nothing records', async () => {
    const signalsSeen = []; const views = []; let starts = 0; let refusals = 0;
    const live = createLiveController({
      audio: { startRawRecording: async () => { starts++; } },
      orchestrator: { isReady: () => false },
      getState: () => state({ status: 'loading' }),
      getLanguage: () => 'en',
      signal: (s) => signalsSeen.push(s),
      batch: { recording: () => false, starting: () => false, processing: () => false },
      kickInit: () => {},
      refusal: () => { refusals++; return { tray: 'loading', detail: 'Not recording: GPU model is still loading', cue: 'refused' }; },
      kept: {}, onIdle: () => {},
      api: () => ({ liveUpdate: async (v) => views.push(v) }),
    });
    await live.toggle();
    assert.strictEqual(refusals, 1);
    assert.strictEqual(starts, 0);
    assert.deepStrictEqual(signalsSeen.map((s) => s.detail), ['Not recording: GPU model is still loading']);
    assert.strictEqual(views.at(-1).active, false);
    assert.strictEqual(live.isBusy(), false);
  });
});

describe('routeRetry follows the one selection', () => {
  const pcm = (modelId) => ({ plan: { modelId }, pcm: new Float32Array(1) });
  const webm = (modelId) => ({ plan: { modelId }, webm: new Uint8Array([1]) });

  test('a recording for the selected model stays on it', () => {
    assert.strictEqual(routeRetry(pcm(A), state(), A).rerouted, false);
    assert.strictEqual(routeRetry(webm(CPU), state({ engine: 'local', modelId: CPU }), null).rerouted, false);
  });

  test('a model that is no longer selected goes to the selected one when the audio can go there', () => {
    const cpu = state({ engine: 'local', modelId: CPU });
    assert.strictEqual(routeRetry(pcm('webgpu-gone'), cpu, null).modelId, CPU);
    assert.strictEqual(routeRetry(webm('local-gone'), cpu, null).modelId, CPU);
    assert.strictEqual(routeRetry(pcm('local-gone'), state(), 'webgpu-loaded').modelId, 'webgpu-loaded');
  });

  test('webm never goes to the GPU, and raw PCM never to a server', () => {
    assert.strictEqual(routeRetry(webm('local-gone'), state(), A).rerouted, false);
    assert.strictEqual(routeRetry(pcm(A), state({ engine: 'remote', modelId: 'srv' }), null).rerouted, false);
  });
});
