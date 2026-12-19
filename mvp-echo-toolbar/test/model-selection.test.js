/**
 * The selection controller (app/main/model-selection.js), against stand-ins for
 * the engine, the installer and the capture window. The end-to-end behaviour over
 * the real modules is test/e2e-switching*.test.js; this file pins the controller's
 * own rules: phases, refusal, supersede, the GPU wait (ready / failed / busy /
 * timeout), restore, probation and the wrapper.
 */
const { describe, test } = require('node:test');
const assert = require('node:assert');

const { createModelSelection, shortText } = require('../app/main/model-selection');

const REGISTRY = {
  rows: {
    'local-a': { id: 'local-a', engine: 'local', status: 'ready' },
    'local-b': { id: 'local-b', engine: 'local', status: 'ready' },
    'webgpu-a': { id: 'webgpu-a', engine: 'webgpu', status: 'ready' },
    'webgpu-b': { id: 'webgpu-b', engine: 'webgpu', status: 'ready' },
    'local-gone': { id: 'local-gone', engine: 'local', status: 'unavailable', statusReason: 'Needs a newer runtime.' },
  },
  get(id) { return this.rows[id] || null; },
  list() { return Object.values(this.rows); },
};

const flush = async (n = 10) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };

function build({ active = 'local-a', plans = {}, probe, switchRemote, avail } = {}) {
  const listeners = new Set();
  const sent = [];
  const pushes = [];
  const logs = [];
  const engineOf = (id) => (id.startsWith('webgpu-') ? 'webgpu' : id.startsWith('local-') ? 'local' : 'remote');
  const engine = {
    state: { modelId: active, engine: engineOf(active), status: 'ready' },
    commits: [],
    released: 0,
    onGpuReport(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    setSelectionController(c) { engine.controller = c; },
    async commitModel(id, opts) {
      engine.commits.push([id, opts]);
      engine.state = { modelId: id, engine: engineOf(id), status: 'ready' };
      return { success: true, modelId: id };
    },
    releaseGpu() { engine.released += 1; },
    noteProof() {},
    localSidecarAdapter: { probe: probe || (async () => ({ success: true })) },
    remoteAdapter: {
      isAvailable: avail || (async () => ({ available: true })),
      switchModel: switchRemote || (async () => {}),
    },
  };
  const installs = [];
  const modelIpc = {
    installPlan: (id) => plans[id] || { known: true, bundled: false, variant: 'v', needsInstall: false },
    install: async (id) => { installs.push(id); return { success: true }; },
    verifyFiles: async () => ({ ok: true }),
    cancel: () => ({ success: true }),
    detailLine() {},
    setSelection() {},
    setMayInstall(fn) { modelIpc.mayInstall = fn; },
    onInstallProgress(fn) { modelIpc.progress = fn; return () => {}; },
    installs,
  };
  const window = { isDestroyed: () => false, webContents: { send: (c, p) => sent.push([c, p]) } };
  const sel = createModelSelection({
    engine,
    modelIpc,
    registry: REGISTRY,
    broadcast: (c, p) => pushes.push([c, JSON.parse(JSON.stringify(p))]),
    getHiddenWindow: () => window,
    log: (m) => logs.push(m),
    gpuLoadDeadlineMs: 200,
    busyRetryMs: 10,
  });
  const report = (r) => { for (const fn of [...listeners]) fn(r); };
  return { sel, engine, modelIpc, sent, pushes, logs, report };
}

const last = (pushes) => pushes[pushes.length - 1][1];
const phasesOf = (pushes, id) => pushes.map(([, p]) => p.jobs[id] && p.jobs[id].phase).filter(Boolean)
  .filter((p, i, a) => a[i - 1] !== p);

describe('select: refusal and shape', () => {
  test('an unavailable row is refused with its own reason, nothing is pushed or committed', async () => {
    const h = build();
    const r = h.sel.select('local-gone');
    assert.deepStrictEqual(r, { accepted: false, code: 'model-unavailable', reason: 'Needs a newer runtime.' });
    assert.strictEqual(h.pushes.length, 0);
    assert.deepStrictEqual(h.engine.commits, []);
  });

  test('a missing id is refused', () => {
    assert.strictEqual(build().sel.select('').accepted, false);
    assert.strictEqual(build().sel.select(42).code, 'BAD_INPUT');
  });

  test('an accepted select answers at once with a job id, and pushes every change with a rising rev', async () => {
    const h = build();
    const r = h.sel.select('local-b');
    assert.strictEqual(r.accepted, true);
    assert.ok(Number.isInteger(r.jobId));
    await flush();
    const revs = h.pushes.map(([, p]) => p.rev);
    assert.deepStrictEqual(revs, [...revs].sort((a, b) => a - b));
    assert.strictEqual(new Set(revs).size, revs.length);
    assert.deepStrictEqual(phasesOf(h.pushes, 'local-b'), ['idle', 'verifying', 'loading', 'ready']);
    assert.deepStrictEqual(last(h.pushes).active, { modelId: 'local-b', engine: 'local' });
    assert.strictEqual(last(h.pushes).pending, null);
  });
});

describe('phases', () => {
  test('a model that needs files goes through downloading with a percentage, then verifying', async () => {
    const h = build({ plans: { 'local-b': { known: true, bundled: false, variant: 'v', needsInstall: true } } });
    h.modelIpc.install = async (id) => {
      h.modelIpc.progress({ modelId: id, pct: 40 });
      h.modelIpc.progress({ modelId: id, pct: 20 });
      h.modelIpc.progress({ modelId: id, pct: 100 });
      return { success: true };
    };
    h.sel.select('local-b');
    await flush();
    const pcts = h.pushes.map(([, p]) => p.jobs['local-b'] && p.jobs['local-b'].pct).filter((x) => typeof x === 'number');
    assert.deepStrictEqual(pcts, [0, 40, 100], 'monotonic, never backwards');
    assert.deepStrictEqual(phasesOf(h.pushes, 'local-b'), ['idle', 'downloading', 'verifying', 'loading', 'ready']);
  });

  test('a failed download names the phase and leaves the previous model active', async () => {
    const h = build({ plans: { 'local-b': { known: true, bundled: false, variant: 'v', needsInstall: true } } });
    h.modelIpc.install = async () => ({ success: false, error: 'GET https://host/x failed', code: 'transport' });
    h.sel.select('local-b');
    await flush();
    const job = last(h.pushes).jobs['local-b'];
    assert.strictEqual(job.phase, 'failed');
    assert.strictEqual(job.failedPhase, 'downloading');
    assert.strictEqual(job.code, 'transport');
    assert.ok(!/https/.test(job.reason), 'no URL in the reason');
    assert.deepStrictEqual(h.engine.commits, []);
    assert.strictEqual(last(h.pushes).active.modelId, 'local-a');
  });

  test('a failed verify stops before the proof', async () => {
    const h = build();
    h.modelIpc.verifyFiles = async () => ({ ok: false, code: 'damaged', reason: '1 model file(s) missing or the wrong size.' });
    let probed = false;
    h.engine.localSidecarAdapter.probe = async () => { probed = true; return { success: true }; };
    h.sel.select('local-b');
    await flush();
    assert.strictEqual(last(h.pushes).jobs['local-b'].failedPhase, 'verifying');
    assert.strictEqual(probed, false);
  });

  test('a CPU proof that fails keeps the previous model and gives a short reason', async () => {
    const h = build({ probe: async () => ({ success: false, code: 'run-failed', error: 'crash at C:\\Users\\someone\\models\\x.onnx 0xc0000409' }) });
    h.sel.select('local-b');
    await flush();
    const job = last(h.pushes).jobs['local-b'];
    assert.deepStrictEqual([job.phase, job.failedPhase, job.code], ['failed', 'loading', 'run-failed']);
    assert.ok(!/someone/.test(job.reason), 'no user path');
    assert.deepStrictEqual(h.engine.commits, []);
    assert.ok(h.logs.some((l) => /local-b job \d+ failed in loading code=run-failed/.test(l)));
  });

  test('a server that does not answer, and one that refuses the model, both fail; no switch route is fine', async () => {
    let h = build({ active: 'local-a', avail: async () => ({ available: false, error: 'Connection refused - server may be offline' }) });
    h.sel.select('srv-a');
    await flush();
    assert.strictEqual(last(h.pushes).jobs['srv-a'].code, 'unreachable');

    h = build({ switchRemote: async () => { throw new Error('unknown model'); } });
    h.sel.select('srv-a');
    await flush();
    assert.strictEqual(last(h.pushes).jobs['srv-a'].code, 'server-refused');

    h = build({ switchRemote: async () => { throw Object.assign(new Error('no route'), { unsupported: true }); } });
    h.sel.select('srv-a');
    await flush();
    assert.strictEqual(last(h.pushes).jobs['srv-a'].phase, 'ready');
  });
});

describe('GPU load proof', () => {
  test('a failed swap for a press leaves the job failed with a reason, never loading', async () => {
    const h = build({ active: 'webgpu-a' });
    h.engine.state = { ...h.engine.state, recordedModelId: 'webgpu-b', liveModelId: 'webgpu-a' };
    assert.deepStrictEqual(await h.sel.activate('webgpu-b'), { accepted: true });
    h.report({ kind: 'failed', modelId: 'webgpu-b', failure: { kind: 'capability' } });
    await flush();
    const job = h.sel.snapshot().jobs['webgpu-b'];
    assert.strictEqual(job.phase, 'failed');
    assert.ok(job.reason);
  });

  test('sends webgpu:load {modelId, jobId} and commits only after the window says ready', async () => {
    const h = build({ active: 'local-a' });
    const { jobId } = h.sel.select('webgpu-a');
    await flush();
    assert.deepStrictEqual(h.sent, [['webgpu:load', { modelId: 'webgpu-a', jobId }]]);
    assert.deepStrictEqual(h.engine.commits, [], 'nothing is committed while the window is loading');
    assert.strictEqual(last(h.pushes).jobs['webgpu-a'].phase, 'loading');
    h.report({ kind: 'ready', ready: false, modelId: 'webgpu-b' }); // another model released: informational
    await flush();
    assert.strictEqual(last(h.pushes).jobs['webgpu-a'].phase, 'loading');
    h.report({ kind: 'ready', ready: true, modelId: 'webgpu-a' });
    await flush();
    assert.deepStrictEqual(h.engine.commits.map((c) => c[0]), ['webgpu-a']);
    assert.strictEqual(last(h.pushes).jobs['webgpu-a'].phase, 'ready');
  });

  test('a failed load keeps the previous GPU model and asks the window to load it again', async () => {
    const h = build({ active: 'webgpu-a' });
    h.sel.select('webgpu-b');
    await flush();
    h.report({ kind: 'failed', modelId: 'webgpu-b', failure: { kind: 'capability', message: 'no f16' } });
    await flush();
    const job = last(h.pushes).jobs['webgpu-b'];
    assert.deepStrictEqual([job.phase, job.failedPhase, job.code, job.reason], ['failed', 'loading', 'capability', 'no f16']);
    assert.deepStrictEqual(h.sent.map((s) => s[1].modelId), ['webgpu-b', 'webgpu-a'], 'the old model is requested back');
    assert.deepStrictEqual(h.engine.commits, []);
    assert.strictEqual(last(h.pushes).active.modelId, 'webgpu-a');
  });

  test("'busy' is retried, not a failure", async () => {
    const h = build();
    h.sel.select('webgpu-a');
    await flush();
    h.report({ kind: 'failed', modelId: 'webgpu-a', failure: { kind: 'unknown', code: 'busy', message: 'busy' } });
    await new Promise((r) => setTimeout(r, 40));
    assert.strictEqual(h.sent.filter((s) => s[1].modelId === 'webgpu-a').length, 2, 'asked again');
    assert.strictEqual(last(h.pushes).jobs['webgpu-a'].phase, 'loading');
    h.report({ kind: 'ready', ready: true, modelId: 'webgpu-a' });
    await flush();
    assert.strictEqual(last(h.pushes).jobs['webgpu-a'].phase, 'ready');
  });

  test('a window that never answers fails at the deadline', async () => {
    const h = build({ active: 'webgpu-a' });
    h.sel.select('webgpu-b');
    await new Promise((r) => setTimeout(r, 260));
    const job = last(h.pushes).jobs['webgpu-b'];
    assert.deepStrictEqual([job.phase, job.code], ['failed', 'timeout']);
    assert.ok(h.sent.some((s) => s[1].modelId === 'webgpu-a'), 'and the previous model is restored');
  });

  test('a cancelled report is not a failure', async () => {
    const h = build();
    h.sel.select('webgpu-a');
    await flush();
    h.report({ kind: 'failed', modelId: 'webgpu-a', failure: { kind: 'cancelled' } });
    await flush();
    assert.strictEqual(last(h.pushes).jobs['webgpu-a'].phase, 'loading');
  });

  test('leaving a GPU load that a superseded job asked for releases the window', async () => {
    const h = build({ active: 'local-a' });
    h.sel.select('webgpu-a');
    await flush();
    h.sel.select('local-b');
    await flush();
    assert.strictEqual(last(h.pushes).jobs['local-b'].phase, 'ready');
    assert.strictEqual(h.engine.released, 1);
  });
});

describe('supersede', () => {
  test('a newer select wins; the older job ends idle and its late reply changes nothing', async () => {
    const h = build();
    let release;
    h.engine.localSidecarAdapter.probe = (id) => (id === 'local-a'
      ? new Promise((r) => { release = () => r({ success: true }); })
      : Promise.resolve({ success: true }));
    h.sel.select('local-a');
    await flush();
    h.sel.select('local-b');
    await flush();
    release();
    await flush();
    assert.strictEqual(last(h.pushes).jobs['local-a'].phase, 'idle');
    assert.strictEqual(last(h.pushes).jobs['local-b'].phase, 'ready');
    assert.deepStrictEqual(h.engine.commits.map((c) => c[0]), ['local-b']);
    assert.strictEqual(last(h.pushes).active.modelId, 'local-b');
  });

  test('a superseded download is cancelled only when the newer one needs a download too', async () => {
    const need = { known: true, bundled: false, variant: 'v', needsInstall: true };
    let h = build({ plans: { 'local-a': need, 'local-b': need } });
    const cancelled = [];
    h.modelIpc.cancel = (id) => cancelled.push(id);
    h.modelIpc.install = () => new Promise(() => {});
    h.sel.select('local-a');
    await flush();
    h.sel.select('local-b');
    await flush();
    assert.deepStrictEqual(cancelled, ['local-a']);

    h = build({ plans: { 'local-a': need } });
    const none = [];
    h.modelIpc.cancel = (id) => none.push(id);
    h.modelIpc.install = () => new Promise(() => {});
    h.sel.select('local-a');
    await flush();
    h.sel.select('local-b');
    await flush();
    assert.deepStrictEqual(none, [], 'the newer model is installed: the download may finish and stays');
  });
});

describe('probation', () => {
  test('a model failure on the first dictation goes back to the previous model and marks the new one', async () => {
    const h = build({ active: 'local-a' });
    h.sel.select('local-b');
    await flush();
    h.sel.noteDictation({ modelId: 'local-b', success: false, code: 'run-failed' });
    await flush();
    assert.deepStrictEqual(h.engine.commits.map((c) => c[0]), ['local-b', 'local-a']);
    const job = last(h.pushes).jobs['local-b'];
    assert.deepStrictEqual([job.phase, job.failedPhase], ['failed', 'first-use']);
    assert.strictEqual(last(h.pushes).active.modelId, 'local-a');
    assert.ok(h.logs.some((l) => /local-b its first dictation failed \(run-failed\); going back to local-a/.test(l)));
  });

  test('going back to a GPU model asks the window to load it', async () => {
    const h = build({ active: 'webgpu-a' });
    h.sel.select('local-b');
    await flush();
    h.sel.noteDictation({ modelId: 'local-b', success: false, code: 'run-failed' });
    await flush();
    assert.deepStrictEqual(h.engine.commits.map((c) => [c[0], c[1].ready]), [['local-b', true], ['webgpu-a', false]]);
    assert.strictEqual(h.sent[h.sent.length - 1][1].modelId, 'webgpu-a');
  });

  test('after one success the choice stands, whatever fails later', async () => {
    const h = build();
    h.sel.select('local-b');
    await flush();
    h.sel.noteDictation({ modelId: 'local-b', success: true });
    h.sel.noteDictation({ modelId: 'local-b', success: false, code: 'run-failed' });
    await flush();
    assert.deepStrictEqual(h.engine.commits.map((c) => c[0]), ['local-b']);
  });

  test('a failure that is not about the model (bad input, ffmpeg) does not revert', async () => {
    const h = build();
    h.sel.select('local-b');
    await flush();
    h.sel.noteDictation({ modelId: 'local-b', success: false, code: 'bad-input' });
    h.sel.noteDictation({ modelId: 'local-b', success: false });
    await flush();
    assert.deepStrictEqual(h.engine.commits.map((c) => c[0]), ['local-b']);
  });

  test('a dictation on another model, and a server model, never trigger a revert', async () => {
    const h = build();
    h.sel.select('local-b');
    await flush();
    h.sel.noteDictation({ modelId: 'local-a', success: false, code: 'run-failed' });
    h.sel.select('srv-a');
    await flush();
    h.sel.noteDictation({ modelId: 'srv-a', success: false, code: 'run-failed' });
    await flush();
    assert.deepStrictEqual(h.engine.commits.map((c) => c[0]), ['local-b', 'srv-a']);
  });

  test('the window failing a probation GPU model reverts it', async () => {
    const h = build({ active: 'local-a' });
    h.sel.select('webgpu-a');
    await flush();
    h.report({ kind: 'ready', ready: true, modelId: 'webgpu-a' });
    await flush();
    h.report({ kind: 'failed', modelId: 'webgpu-a', failure: { kind: 'capability', message: 'device lost' } });
    await flush();
    assert.deepStrictEqual(h.engine.commits.map((c) => c[0]), ['webgpu-a', 'local-a']);
    assert.strictEqual(last(h.pushes).jobs['webgpu-a'].failedPhase, 'first-use');
  });
});

describe('the switchModel wrapper and ipc', () => {
  test('switchAndWait resolves with the job outcome', async () => {
    let h = build();
    assert.deepStrictEqual(await h.sel.switchAndWait('local-b'), { success: true, modelId: 'local-b' });
    h = build({ probe: async () => ({ success: false, code: 'run-failed', error: 'boom' }) });
    assert.deepStrictEqual(await h.sel.switchAndWait('local-b'), { success: false, modelId: 'local-b', error: 'boom', code: 'run-failed' });
    h = build();
    const r = await h.sel.switchAndWait('local-gone');
    assert.strictEqual(r.success, false);
    assert.strictEqual(r.code, 'model-unavailable');
  });

  test('a superseded wrapper call says so and is a success, as before', async () => {
    const h = build();
    let release;
    h.engine.localSidecarAdapter.probe = () => new Promise((r) => { release = () => r({ success: true }); });
    const first = h.sel.switchAndWait('local-a');
    await flush();
    h.engine.localSidecarAdapter.probe = async () => ({ success: true });
    h.sel.select('local-b');
    release();
    assert.deepStrictEqual(await first, { success: true, modelId: 'local-a', superseded: true });
  });

  test('registers model:select and model:get-selection', async () => {
    const h = build();
    const handlers = new Map();
    h.sel.register({ handle: (c, fn) => handlers.set(c, fn) });
    assert.deepStrictEqual([...handlers.keys()].sort(), ['model:activate', 'model:get-selection', 'model:select']);
    const r = await handlers.get('model:select')({}, 'local-b');
    assert.strictEqual(r.accepted, true);
    await flush();
    const snap = await handlers.get('model:get-selection')({});
    assert.strictEqual(snap.jobs['local-b'].phase, 'ready');
    assert.strictEqual(snap.active.modelId, 'local-b');
  });

  test('it attaches itself to the engine and model-ipc, and ensure may fetch only while the model is loading', async () => {
    const h = build();
    assert.strictEqual(h.engine.controller, h.sel);
    assert.strictEqual(h.modelIpc.mayInstall('webgpu-a'), false);
    h.sel.select('webgpu-a');
    await flush();
    assert.strictEqual(h.modelIpc.mayInstall('webgpu-a'), true);
    assert.strictEqual(h.modelIpc.mayInstall('webgpu-b'), false);
  });
});

describe('shortText', () => {
  test('removes URLs and absolute paths, collapses whitespace, and shortens', () => {
    assert.strictEqual(shortText('failed\n  GET https://x.test/a?b=1 at C:\\Users\\me\\m.onnx and /home/me/m.onnx'), 'failed GET <url> at <path> and <path>');
    assert.ok(shortText('x'.repeat(500)).length <= 140);
    assert.strictEqual(shortText(new Error('boom')), 'boom');
  });
});
