/** Selecting a CPU model warms the resident host after commit; GPU/remote selects and failed proofs do not. */
const { test } = require('node:test');
const assert = require('node:assert');
const { createModelSelection } = require('../app/main/model-selection');

const REG = {
  rows: { 'local-a': { id: 'local-a', engine: 'local', status: 'ready' }, 'local-b': { id: 'local-b', engine: 'local', status: 'ready' }, 'webgpu-a': { id: 'webgpu-a', engine: 'webgpu', status: 'ready' } },
  get(id) { return this.rows[id] || null; }, list() { return Object.values(this.rows); },
};
const flush = async (n = 15) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };

function build({ probeOk = true, prewarm } = {}) {
  const warmed = [];
  const engine = {
    state: { modelId: 'local-a', engine: 'local', status: 'ready' },
    onGpuReport() { return () => {}; }, setSelectionController() {},
    async commitModel(id) { engine.state = { modelId: id, engine: id.startsWith('webgpu') ? 'webgpu' : 'local', status: 'ready' }; return { success: true, modelId: id }; },
    releaseGpu() {}, noteProof() {},
    prewarmCpu: prewarm || (async (id) => { warmed.push(id); return true; }),
    localSidecarAdapter: { probe: async () => (probeOk ? { success: true } : { success: false, error: 'x' }) },
    remoteAdapter: { isAvailable: async () => ({ available: true }), switchModel: async () => {} },
  };
  const modelIpc = {
    installPlan: () => ({ known: true, bundled: false, variant: 'v', needsInstall: false }),
    install: async () => ({ success: true }), verifyFiles: async () => ({ ok: true }), cancel: () => ({ success: true }),
    detailLine() {}, setSelection() {}, setMayInstall() {}, onInstallProgress() { return () => {}; },
  };
  const sel = createModelSelection({
    engine, modelIpc, registry: REG, broadcast() {}, getHiddenWindow: () => ({ isDestroyed: () => false, webContents: { send() {} } }),
    log() {}, gpuLoadDeadlineMs: 200, busyRetryMs: 10,
  });
  return { sel, warmed };
}

test('a committed CPU model is prewarmed', async () => {
  const h = build(); h.sel.select('local-b'); await flush();
  assert.deepStrictEqual(h.warmed, ['local-b']);
});

test('a failed proof does not prewarm', async () => {
  const h = build({ probeOk: false }); h.sel.select('local-b'); await flush();
  assert.deepStrictEqual(h.warmed, []);
});

test('a prewarm that throws or rejects never breaks the selection', async () => {
  const h = build({ prewarm: async () => { throw new Error('boom'); } }); const r = h.sel.select('local-b'); await flush();
  assert.strictEqual(r.accepted, true);
});
