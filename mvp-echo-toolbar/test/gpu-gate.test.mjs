// Lane P (wave 4): the GPU gate. Pure logic with fake adapters/devices; no GPU. [V] fake-driven.
import { test, describe } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { acquireOrtDevice, gpuSessionOptions, assertSessionOnDevice, setAllowSoftwareGpu, isSoftwareAdapter, readAdapterFacts } = await import('../app/renderer/app/webgpu/ort-device.ts');
const { EngineSlot, classifyResult, gatedLoad, assertMayTry, SLOW_RTF } = await import('../app/renderer/app/webgpu/gpu-gate.ts');
const probe = require('../app/main/gpu-probe.js');
const { createGpuRecordStore } = require('../app/main/gpu-record.js');

function fakeGpu({ info = {}, adapterFlag, features = ['shader-f16', 'subgroups'], limits = {}, requestDevice } = {}) {
  const asked = [];
  const device = { limits: { maxStorageBufferBindingSize: 2147483644, maxBufferSize: 2147483648 }, queue: { submit: () => {} }, createBuffer: () => ({}), destroy() { this.destroyed = true; } };
  const adapter = {
    info: { vendor: 'nvidia', architecture: 'turing', description: 'GTX 1650', ...info },
    ...(adapterFlag === undefined ? {} : { isFallbackAdapter: adapterFlag }),
    features: new Set(features),
    limits: { maxStorageBufferBindingSize: 2147483644, maxBufferSize: 2147483648, maxBindGroups: 4, ...limits },
    requestDevice: requestDevice ?? (async (d) => { asked.push(d); return device; }),
  };
  return { gpu: { requestAdapter: async (o) => { asked.push({ adapterOpts: o }); return adapter; } }, asked, device };
}

describe('ort-device: refusal', () => {
  test('no navigator.gpu refuses with a plain reason', async () => {
    await assert.rejects(acquireOrtDevice({ gpu: null, }), /no WebGPU|navigator\.gpu/);
  });
  test('no adapter refuses', async () => {
    await assert.rejects(acquireOrtDevice({ gpu: { requestAdapter: async () => null } }), /no WebGPU adapter/);
  });
  test('a software adapter (info.isFallbackAdapter) refuses unless the test flag is on', async () => {
    setAllowSoftwareGpu(false);
    const f = fakeGpu({ info: { vendor: 'google', architecture: 'swiftshader', description: '', isFallbackAdapter: true } });
    await assert.rejects(acquireOrtDevice({ gpu: f.gpu }), /software renderer/);
    assert.equal(f.asked.filter((a) => a.requiredFeatures).length, 0, 'no device may be created on a refused adapter');
    setAllowSoftwareGpu(true);
    try { const d = await acquireOrtDevice({ gpu: f.gpu }); assert.ok(d.device); } finally { setAllowSoftwareGpu(false); }
  });
  test('software is recognised by name even when the fallback flag is absent', () => {
    for (const n of ['SwiftShader', 'llvmpipe', 'Microsoft Basic Render Driver', 'WARP']) {
      assert.equal(isSoftwareAdapter({ vendor: '', architecture: n, description: '', fallback: null }), true, n);
    }
    assert.equal(isSoftwareAdapter({ vendor: 'nvidia', architecture: 'turing', description: 'GTX 1650', fallback: false }), false);
  });
  test('a device the adapter refuses fails loudly (no silent retry on default limits)', async () => {
    const f = fakeGpu({ requestDevice: async () => { throw new Error('limit too high'); } });
    await assert.rejects(acquireOrtDevice({ gpu: f.gpu }), /refused the device \(adapter-max limits\): limit too high/);
  });
});

describe('ort-device: limits and EP option', () => {
  test('adapter-max requests the adapter limits and the features it has; asks for high-performance', async () => {
    const f = fakeGpu();
    const d = await acquireOrtDevice({ gpu: f.gpu });
    assert.equal(f.asked[0].adapterOpts.powerPreference, 'high-performance');
    const desc = f.asked[1];
    assert.deepEqual(desc.requiredFeatures.sort(), ['shader-f16', 'subgroups']);
    assert.equal(desc.requiredLimits.maxStorageBufferBindingSize, 2147483644);
    assert.equal(desc.requiredLimits.maxBufferSize, 2147483648);
    assert.equal(d.limitsMode, 'adapter-max');
  });
  test('default mode asks for no limits (the differential canary arm)', async () => {
    const f = fakeGpu();
    const d = await acquireOrtDevice({ gpu: f.gpu, limitsMode: 'default' });
    assert.equal(f.asked[1].requiredLimits, undefined);
    assert.equal(d.limitsMode, 'default');
  });
  test('no shader-f16 on the adapter: it is not requested', async () => {
    const f = fakeGpu({ features: [] });
    const d = await acquireOrtDevice({ gpu: f.gpu });
    assert.deepEqual(f.asked[1].requiredFeatures, []);
    assert.equal(d.shaderF16, false);
  });
  test('the session options carry the documented { name, device } form and nothing else', async () => {
    const f = fakeGpu();
    const d = await acquireOrtDevice({ gpu: f.gpu });
    assert.deepEqual(gpuSessionOptions(d), { executionProviders: [{ name: 'webgpu', device: d.device }] });
  });
  test('usage proof: no work on our device means the session is not on the GPU', async () => {
    const f = fakeGpu();
    const d = await acquireOrtDevice({ gpu: f.gpu });
    assert.throws(() => assertSessionOnDevice(d, 'the encoder'), /saw no work/);
    d.device.createBuffer({}); d.device.queue.submit([]);
    assertSessionOnDevice(d, 'the encoder');
  });
  test('readAdapterFacts finds the fallback flag on the adapter or on info; null when absent', () => {
    assert.equal(readAdapterFacts(fakeGpu({ adapterFlag: true }).gpu && { info: {}, isFallbackAdapter: true, features: new Set(), limits: {} }).fallback, true);
    assert.equal(readAdapterFacts({ info: { isFallbackAdapter: true }, features: new Set(), limits: {} }).fallback, true);
    assert.equal(readAdapterFacts({ info: {}, features: new Set(), limits: {} }).fallback, null);
  });
});

describe('engine slot', () => {
  test('a second engine while one is alive throws, release lets the next in', () => {
    const s = new EngineSlot();
    s.acquire('a');
    assert.throws(() => s.acquire('b'), /second GPU engine .*"a"/);
    s.release('a'); s.acquire('b'); assert.equal(s.alive, 'b');
  });
});

describe('result classification', () => {
  test('failed / slow / ok', () => {
    assert.equal(classifyResult({ canaryWer: 0.5, maxWer: 0.3, rtf: 0.1 }), 'failed');
    assert.equal(classifyResult({ canaryWer: null, maxWer: 0.3, rtf: 0.1 }), 'failed');
    assert.equal(classifyResult({ canaryWer: null, maxWer: 0.3, rtf: 0.1, requireCanary: false }), 'ok');
    assert.equal(classifyResult({ canaryWer: 0, maxWer: 0.3, rtf: SLOW_RTF + 0.1 }), 'slow');
    assert.equal(classifyResult({ canaryWer: 0.02, maxWer: 0.3, rtf: 0.2 }), 'ok');
  });
});

function fakeBridge(store) {
  return {
    begin: async (i) => { try { store.begin(i); return { success: true }; } catch (e) { return { success: false, error: e.message }; } },
    finish: async (r) => { store.finish(r); return { success: true }; },
    decide: async (a) => ({ success: true, data: store.decide(a.model_id, a.variant, a) }),
  };
}
const META = { app: '3.2.4', electron: '43.4.0', ort_web: '1.30.0' };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'gpu-gate-'));

describe('sentinel and record (renderer gate + main store)', () => {
  test('success: sentinel exists DURING the load, is cleared after, record says ok', async () => {
    const dir = tmp(); const store = createGpuRecordStore(dir, META); const slotModel = 'm-ok';
    let during;
    const { gpuSlot } = await import('../app/renderer/app/webgpu/gpu-gate.ts');
    await gatedLoad(fakeBridge(store), { model_id: slotModel }, 0.3, async () => { during = fs.existsSync(store.sentinelFile); return { canaryWer: 0.02, rtf: 0.2, loadMs: 1234 }; });
    assert.equal(during, true, 'sentinel is written BEFORE the load');
    assert.equal(fs.existsSync(store.sentinelFile), false, 'clean exit leaves no stale sentinel');
    const rec = store.records().rows[slotModel];
    assert.equal(rec.result, 'ok'); assert.equal(rec.load_ms, 1234); assert.equal(rec.schema, 'mvp-gpu-record/1'); assert.equal(rec.ort_web, '1.30.0');
    gpuSlot.release(slotModel);
  });
  test('a capability failure records failed with the error, clears the sentinel, frees the slot', async () => {
    const dir = tmp(); const store = createGpuRecordStore(dir, META);
    const { gpuSlot } = await import('../app/renderer/app/webgpu/gpu-gate.ts');
    const { LoadError } = await import('../app/renderer/app/webgpu/failure-kind.ts');
    await assert.rejects(gatedLoad(fakeBridge(store), { model_id: 'm-bad' }, 0.3, async () => { throw new LoadError('warmup blew up', 'warmup', { bytesVerified: true }); }), /blew up/);
    assert.equal(fs.existsSync(store.sentinelFile), false);
    assert.equal(store.records().rows['m-bad'].result, 'failed');
    assert.match(store.records().rows['m-bad'].error_text, /blew up/);
    assert.equal(gpuSlot.alive, null);
  });
  test('a failed load proof (the GPU ran and was wrong) records failed', async () => {
    const store = createGpuRecordStore(tmp(), META);
    const err = Object.assign(new Error('load proof failed: canary WER 0.9'), { proofFailed: true });
    await assert.rejects(gatedLoad(fakeBridge(store), { model_id: 'm-proof' }, 0.3, async () => { throw err; }), /load proof failed/);
    assert.equal(store.records().rows['m-proof'].result, 'failed');
  });
  test('a failure that is not evidence about the GPU records inconclusive, keeps the error, clears the sentinel, and does not block a retry', async () => {
    const store = createGpuRecordStore(tmp(), META);
    const { gpuSlot } = await import('../app/renderer/app/webgpu/gpu-gate.ts');
    const { LoadError } = await import('../app/renderer/app/webgpu/failure-kind.ts');
    for (const [id, e] of [['m-plain', new Error('createSession blew up')], ['m-fetch', new LoadError('offline', 'fetch')], ['m-dev', new LoadError('lost', 'device')]]) {
      await assert.rejects(gatedLoad(fakeBridge(store), { model_id: id }, 0.3, async () => { throw e; }));
      const rec = store.records().rows[id];
      assert.equal(rec.result, 'inconclusive', id); assert.match(rec.error_text, new RegExp(e.message));
      assert.equal(fs.existsSync(store.sentinelFile), false); assert.equal(gpuSlot.alive, null);
      assert.equal(store.decide(id, null, {}).allow, true, 'inconclusive never refuses a retry');
    }
  });
  test('REGRESSION: a canary clip missing from the build is inconclusive, not failed, and the next attempt is allowed', async () => {
    const { loadCanaryClip } = await import('../app/renderer/app/webgpu/canary-clip.ts');
    const { LoadError } = await import('../app/renderer/app/webgpu/failure-kind.ts');
    const realFetch = globalThis.fetch;
    globalThis.fetch = async () => { throw new TypeError('Failed to fetch'); };
    try {
      await assert.rejects(loadCanaryClip(), (e) => e instanceof LoadError && e.phase === 'prepare' && /Failed to fetch/.test(e.message));
      globalThis.fetch = async () => ({ ok: false, status: 404 });
      await assert.rejects(loadCanaryClip(), (e) => e instanceof LoadError && e.phase === 'prepare' && /HTTP 404/.test(e.message));
      const store = createGpuRecordStore(tmp(), META);
      await assert.rejects(gatedLoad(fakeBridge(store), { model_id: 'm-nocanary' }, 0.3, () => loadCanaryClip()), /HTTP 404/);
      assert.equal(store.records().rows['m-nocanary'].result, 'inconclusive');
      assert.equal(store.decide('m-nocanary', null, {}).allow, true);
      await assertMayTry(fakeBridge(store), { model_id: 'm-nocanary' });
    } finally { globalThis.fetch = realFetch; }
  });
  test('decide: a verdict from another app / ORT / Electron version is re-probed with or without an adapter; same everything still refuses', () => {
    const dir = tmp(); const a = createGpuRecordStore(dir, META);
    a.begin({ model_id: 'm-old', variant: 'fp16', adapter: { vendor: 'nvidia', architecture: 'turing', description: 'GTX' } });
    createGpuRecordStore(dir, META).sweepStale(); // failed, under META
    const GPU = { adapter: { vendor: 'nvidia', architecture: 'turing', description: 'GTX' } };
    assert.equal(createGpuRecordStore(dir, { ...META, app: '3.2.5' }).decide('m-old', 'fp16', {}).allow, true, 'other app, no adapter');
    assert.equal(createGpuRecordStore(dir, { ...META, app: '3.2.5' }).decide('m-old', 'fp16', undefined).allow, true, 'other app, no current');
    assert.equal(createGpuRecordStore(dir, { ...META, ort_web: '1.31.0' }).decide('m-old', 'fp16', {}).allow, true, 'other ort');
    assert.equal(createGpuRecordStore(dir, { ...META, electron: '44.0.0' }).decide('m-old', 'fp16', GPU).allow, true, 'other electron, same adapter');
    const same = createGpuRecordStore(dir, META);
    assert.equal(same.decide('m-old', 'fp16', {}).allow, false, 'same everything, no adapter: refused');
    assert.equal(same.decide('m-old', 'fp16', GPU).allow, false, 'same everything, same adapter: refused');
    assert.equal(same.decide('m-old', 'fp16', { adapter: { vendor: 'amd', architecture: 'rdna', description: 'RX' } }).allow, true, 'other adapter');
  });
  test('a canary above the WER bound fails the row loudly', async () => {
    const store = createGpuRecordStore(tmp(), META);
    await assert.rejects(gatedLoad(fakeBridge(store), { model_id: 'm-wer' }, 0.3, async () => ({ canaryWer: 0.9, rtf: 0.1, loadMs: 1 })), /load proof failed/);
    assert.equal(store.records().rows['m-wer'].result, 'failed');
  });
  test('a process that dies mid-load leaves the sentinel; the next start marks the row failed and refuses a retry', async () => {
    const dir = tmp(); const a = createGpuRecordStore(dir, META);
    a.begin({ model_id: 'm-crash', variant: 'fp16', adapter: { vendor: 'nvidia', architecture: 'turing', description: 'GTX' } }); // ...then the process dies
    const b = createGpuRecordStore(dir, META); // next start
    const swept = b.sweepStale();
    assert.equal(swept.result, 'failed'); assert.equal(swept.previous_run_crashed, true);
    assert.equal(fs.existsSync(b.sentinelFile), false);
    const d = b.decide('m-crash', 'fp16', { adapter: { vendor: 'nvidia', architecture: 'turing', description: 'GTX' } });
    assert.equal(d.allow, false); assert.match(d.reason, /not retried/);
    await assert.rejects(assertMayTry(fakeBridge(b), { model_id: 'm-crash', variant: 'fp16', adapter: { vendor: 'nvidia', architecture: 'turing', description: 'GTX' } }), /not retried/);
    // a different GPU, or a new app version, is allowed to try again
    assert.equal(b.decide('m-crash', 'fp16', { adapter: { vendor: 'amd', architecture: 'rdna', description: 'RX' } }).allow, true);
    assert.equal(createGpuRecordStore(dir, { ...META, app: '3.2.5' }).decide('m-crash', 'fp16', { adapter: { vendor: 'nvidia', architecture: 'turing', description: 'GTX' } }).allow, true);
  });
  test('no sentinel at start: sweepStale does nothing', () => {
    assert.equal(createGpuRecordStore(tmp(), META).sweepStale(), null);
  });
  test('a second begin while a sentinel is live is refused (one engine at a time across processes)', () => {
    const s = createGpuRecordStore(tmp(), META); s.begin({ model_id: 'a' });
    assert.throws(() => s.begin({ model_id: 'b' }), /one GPU engine at a time/);
  });
  test('the record holds no transcript text field', () => {
    const s = createGpuRecordStore(tmp(), META); s.begin({ model_id: 'x' });
    const rec = s.finish({ result: 'ok', load_ms: 1 });
    assert.equal(Object.keys(rec).some((k) => /text$/i.test(k) && k !== 'error_text'), false);
  });
});

describe('main side: probe verdict and switches', () => {
  const swift = { available: true, vendor: 'google', architecture: 'swiftshader', description: '', fallbackOnAdapter: null, fallbackOnInfo: true, features: [], limits: {} };
  const real = { available: true, vendor: 'nvidia', architecture: 'turing', description: 'GTX 1650', fallbackOnAdapter: false, fallbackOnInfo: false, features: ['shader-f16'], limits: { maxStorageBufferBindingSize: 2147483644, maxBufferSize: 2147483648 } };
  test('no adapter refuses with the reason', () => {
    const v = probe.evaluateAdapterProbe({ available: false, error: 'requestAdapter returned null' });
    assert.equal(v.ok, false); assert.match(v.reason, /GPU unavailable: requestAdapter returned null/);
  });
  test('software adapter refuses outside the test flag, passes inside, and says software', () => {
    assert.equal(probe.evaluateAdapterProbe(swift).ok, false);
    const v = probe.evaluateAdapterProbe(swift, { allowSoftware: true });
    assert.equal(v.ok, true); assert.equal(v.software, true);
  });
  test('a real adapter passes', () => { const v = probe.evaluateAdapterProbe(real); assert.equal(v.ok, true); assert.equal(v.software, false); });
  test('the software test flag comes only from --allow-software-gpu or MVP_ALLOW_SOFTWARE_GPU', () => {
    assert.equal(probe.softwareGpuAllowed([], {}), false);
    assert.equal(probe.softwareGpuAllowed(['--allow-software-gpu'], {}), true);
    assert.equal(probe.softwareGpuAllowed([], { MVP_ALLOW_SOFTWARE_GPU: '1' }), true);
  });
  test('--force_high_performance_gpu is appended by default, not with the off switch', () => {
    const calls = []; const app = { commandLine: { appendSwitch: (...a) => calls.push(a) } };
    const r = probe.applyGpuSwitches(app, { argv: [], env: {} });
    assert.deepEqual(calls, [['force_high_performance_gpu']]); assert.equal(r.forceHighPerformance, true);
    calls.length = 0;
    probe.applyGpuSwitches(app, { argv: ['--no-force-high-performance-gpu'], env: {} });
    assert.deepEqual(calls, []);
  });
  test('the probe source asks for high-performance and reads both fallback flag locations', () => {
    assert.match(probe.ADAPTER_PROBE_SOURCE, /powerPreference: 'high-performance'/);
    assert.match(probe.ADAPTER_PROBE_SOURCE, /a\.isFallbackAdapter/); assert.match(probe.ADAPTER_PROBE_SOURCE, /i\.isFallbackAdapter/);
  });
});
