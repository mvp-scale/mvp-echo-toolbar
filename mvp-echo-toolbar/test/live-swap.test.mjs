import { test } from 'node:test';
import assert from 'node:assert';
const { createLiveController } = await import('../app/renderer/app/live/use-live-transcribe.ts');
const { swapSignal } = await import('../app/renderer/app/state-signal.ts');

test('a live press for a GPU model that is not loaded says it is switching, asks for it and records nothing', async () => {
  const signals = []; const swaps = []; const views = []; let starts = 0;
  const live = createLiveController({
    audio: { startRawRecording: async () => { starts++; } },
    orchestrator: { isReady: () => true },
    getState: () => ({ rev: 1, engine: 'webgpu', modelId: 'webgpu-a', recordedModelId: 'webgpu-a', liveModelId: 'webgpu-b', status: 'ready', gpu: 'usable', reason: null }),
    getLanguage: () => 'en',
    signal: (s) => signals.push(s),
    batch: { recording: () => false, starting: () => false, processing: () => false },
    kickInit: () => {}, refusal: () => assert.fail('the switching signal is the answer'),
    kept: {}, onIdle: () => {},
    swap: (id) => { swaps.push(id); return Promise.reject(new Error('busy')); },
    api: () => ({ liveUpdate: async (v) => views.push(v) }),
  });
  await live.toggle();
  assert.deepStrictEqual(swaps, ['webgpu-b']);
  assert.deepStrictEqual(signals, [swapSignal()]);
  assert.strictEqual(starts, 0);
  assert.strictEqual(views.at(-1).active, false);
  assert.strictEqual(live.isBusy(), false, 'the next press is free');
});
