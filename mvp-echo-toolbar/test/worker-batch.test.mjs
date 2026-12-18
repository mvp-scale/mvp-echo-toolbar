/** `transcribe-batch` through the real worker and orchestrator: a model without a batch decoder answers window by window. */
import { test } from 'node:test';
import assert from 'node:assert';
import { fakeMachine, spawn, STORE_URLS } from '../testkit/worker-harness.mjs';

const { InferenceOrchestrator } = await import('../app/renderer/app/webgpu/inference-orchestrator.ts');

test('several windows go in one request and come back in order', async () => {
  const m = fakeMachine();
  let k = 0;
  m.createModel = async () => ({ transcribe: async () => ({ utterance_text: `w${k++}` }) });
  const { log } = console;
  console.log = () => {};
  const orch = new InferenceOrchestrator(spawn);
  try {
    await orch.initialize('webgpu-hybrid', undefined, 'fp32', { modelId: 'row', loader: 'parakeet-js', urls: { ...STORE_URLS }, filenames: STORE_URLS.filenames, loaderOptions: {} });
    k = 0;
    const out = await orch.transcribeBatch([new Float32Array(16000), new Float32Array(8000)]);
    assert.deepStrictEqual(out.map((r) => r.text), ['w0', 'w1']);
  } finally { console.log = log; orch.dispose(); }
});
