/**
 * MM3-0018 Q3: is a selection written to engine-state.json only AFTER its load
 * proof? Real modules end to end (registry, installer, model-ipc, selection
 * controller, engine-manager, persistence in a temp userData); fakes only at the
 * edges. The file is read from disk while each proof is still in flight, and
 * again once it has failed.
 *
 * The only writers are EngineManager.commitModel (called by model-selection.js
 * after the proof) and the startup restore; `switchModel` is a wrapper over the
 * controller in the app (the commit-first path exists for a bare manager only).
 */
const { describe, test } = require('node:test');
const assert = require('node:assert');
const { createHarness } = require('../testkit/fake-switching-harness');

const CPU_A = 'local-fast';
const CPU_B = 'local-fluid-speech-pro';
const GPU_A = 'webgpu-parakeet-0.6b';
const GPU_B = 'webgpu-fluid-speech-pro';
const spin = async () => { for (let i = 0; i < 30; i++) await new Promise((r) => setImmediate(r)); };

describe('engine-state.json is written only after the load proof', () => {
  test('a GPU load still in flight: the file still names the previous model; once it passes, the new one', async () => {
    const h = await createHarness({ selected: CPU_A, preinstall: [GPU_A] });
    try {
      h.window.holdLoad(GPU_A);
      const pending = h.select(GPU_A);
      await spin();
      assert.strictEqual(h.snapshot().persisted.modelId, CPU_A, 'written before the proof');
      assert.strictEqual(h.snapshot().state.modelId, CPU_A);
      h.window.releaseLoad(GPU_A);
      await pending;
      await h.settle();
      assert.strictEqual(h.snapshot().persisted.modelId, GPU_A);
    } finally { await h.dispose(); }
  });

  test('a GPU load that fails: the file never names the failed model', async () => {
    const h = await createHarness({ selected: CPU_A, preinstall: [GPU_A] });
    try {
      h.windowFaults.set(GPU_A, 'capability');
      const out = await h.select(GPU_A);
      await h.settle();
      assert.notStrictEqual(out.kind, 'ready');
      assert.strictEqual(h.snapshot().persisted.modelId, CPU_A);
    } finally { await h.dispose(); }
  });

  test('a download in flight: the file still names the previous model', async () => {
    const h = await createHarness({ selected: GPU_A, preinstall: [] });
    try {
      h.host.hold(CPU_B);
      const pending = h.select(CPU_B);
      await spin();
      assert.strictEqual(h.snapshot().persisted.modelId, GPU_A, 'written while still downloading');
      h.host.release(CPU_B);
      await pending;
    } finally { await h.dispose(); }
  });

  test('a CPU proof that fails after the files are in: the file is untouched', async () => {
    const h = await createHarness({ selected: GPU_A, preinstall: [CPU_B] });
    try {
      const { REGISTRY } = require('../testkit/fake-switching-harness');
      const key = `/${REGISTRY.get(CPU_B).storeKey}/`;
      h.sherpa.setFault('crash', (args) => args.some((a) => String(a).replace(/\\/g, '/').includes(key)));
      const out = await h.select(CPU_B);
      await h.settle();
      assert.notStrictEqual(out.kind, 'ready');
      assert.strictEqual(h.snapshot().persisted.modelId, GPU_A);
    } finally { await h.dispose(); }
  });
});
