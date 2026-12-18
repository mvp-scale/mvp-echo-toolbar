'use strict';
/**
 * GPU gate, main-process half (wave 4, lane P). Pure helpers plus two thin Electron calls:
 *  - applyGpuSwitches(): `--force_high_performance_gpu` before ready, ON by default (switch forceHighPerformanceGpu),
 *    the one place that touches app.commandLine for the GPU choice. Whether Chromium honours it for WebGPU on
 *    Windows is UNTESTED (a4.md C1); the adapter really obtained is logged and recorded either way.
 *  - listGpus(): app.getGPUInfo('basic') reduced to ids, which one is active, and the driver. No text from users.
 *  - evaluateAdapterProbe(): the refusal rule. No adapter, or a software/fallback adapter, is refused with a plain
 *    reason; a software adapter is allowed ONLY under the test flag (--allow-software-gpu / MVP_ALLOW_SOFTWARE_GPU).
 * Name note: app/stt/adapters/webgpu-bridge-adapter.js owns GPU_PROBE_SOURCE (availability); this file's source is
 * ADAPTER_PROBE_SOURCE (identity, features, limits). They do not share names.
 */
const { switchOn } = require('./switches');

const ALLOW_SOFTWARE_FLAG = '--allow-software-gpu';
const ALLOW_SOFTWARE_ENV = 'MVP_ALLOW_SOFTWARE_GPU';
/** The renderer-side spelling (additionalArguments), read by the preload. */
const RENDERER_ALLOW_SOFTWARE_ARG = '--mvp-allow-software-gpu';

function softwareGpuAllowed(argv = process.argv, env = process.env) {
  return argv.includes(ALLOW_SOFTWARE_FLAG) || !!env[ALLOW_SOFTWARE_ENV];
}

function applyGpuSwitches(app, { argv = process.argv, env = process.env, log = () => {} } = {}) {
  const on = switchOn('forceHighPerformanceGpu', argv, env);
  if (on) app.commandLine.appendSwitch('force_high_performance_gpu');
  log(`GPU gate: force_high_performance_gpu ${on ? 'ON' : 'off (switch)'}; software adapters ${softwareGpuAllowed(argv, env) ? 'ALLOWED (test flag)' : 'refused'}`);
  return { forceHighPerformance: on, softwareAllowed: softwareGpuAllowed(argv, env) };
}

/** Runs in a hidden renderer (executeJavaScript). Returns a JSON-safe object; never throws. */
const ADAPTER_PROBE_SOURCE = `(async () => {
  try {
    if (!navigator.gpu) return { available: false, error: 'navigator.gpu is missing' };
    const a = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
    if (!a) return { available: false, error: 'requestAdapter returned null' };
    const i = a.info || {};
    return { available: true,
      vendor: String(i.vendor || ''), architecture: String(i.architecture || ''), description: String(i.description || i.device || ''),
      fallbackOnAdapter: typeof a.isFallbackAdapter === 'boolean' ? a.isFallbackAdapter : null,
      fallbackOnInfo: typeof i.isFallbackAdapter === 'boolean' ? i.isFallbackAdapter : null,
      features: [...a.features].map(String).sort(),
      limits: { maxStorageBufferBindingSize: a.limits.maxStorageBufferBindingSize, maxBufferSize: a.limits.maxBufferSize } };
  } catch (e) { return { available: false, error: String((e && e.message) || e).slice(0, 200) }; }
})()`;

const SOFTWARE_NAME = /swiftshader|llvmpipe|software|microsoft basic render|\bwarp\b/i;

/** The refusal rule on a probe result. { ok, reason, adapter, software } ; reason is plain text for the user. */
function evaluateAdapterProbe(p, { allowSoftware = false } = {}) {
  if (!p || p.available !== true) return { ok: false, software: false, adapter: null, reason: `GPU unavailable: ${(p && p.error) || 'no WebGPU adapter'}` };
  const fallback = p.fallbackOnAdapter === true || p.fallbackOnInfo === true;
  const software = fallback || SOFTWARE_NAME.test(`${p.vendor} ${p.architecture} ${p.description}`);
  const adapter = {
    vendor: p.vendor, architecture: p.architecture, description: p.description, fallback: software ? true : (p.fallbackOnAdapter ?? p.fallbackOnInfo ?? null),
    features: p.features || [], limits: p.limits || {},
  };
  if (software && !allowSoftware) {
    return { ok: false, software: true, adapter, reason: `GPU unavailable: the only adapter is a software renderer (${p.description || p.vendor || 'unnamed'}); a GPU row will not run on it` };
  }
  return { ok: true, software, adapter, reason: null };
}

async function listGpus(app) {
  try {
    const g = await app.getGPUInfo('basic');
    const list = (g.gpuDevice || []).map((d) => ({ vendorId: d.vendorId, deviceId: d.deviceId, active: !!d.active, driverVendor: d.driverVendor || null, driverVersion: d.driverVersion || null }));
    return { ok: true, gpus: list, active: list.filter((d) => d.active), hybrid: list.length > 1 };
  } catch (e) { return { ok: false, error: String((e && e.message) || e).slice(0, 200), gpus: [], active: [], hybrid: false }; }
}

/** Probe through a hidden window's webContents, return the gate verdict plus the GPU list. */
async function probeWindow(webContents, app, { allowSoftware = softwareGpuAllowed(), log = () => {} } = {}) {
  const raw = await webContents.executeJavaScript(ADAPTER_PROBE_SOURCE);
  const verdict = evaluateAdapterProbe(raw, { allowSoftware });
  const gpus = await listGpus(app);
  log(`GPU gate: adapter obtained = ${verdict.adapter ? `${verdict.adapter.vendor}/${verdict.adapter.architecture} "${verdict.adapter.description}" fallback=${verdict.adapter.fallback}` : 'none'}; active GPU(s) per Chromium = ${gpus.active.map((d) => `${d.vendorId}:${d.deviceId}`).join(',') || 'unknown'}; verdict=${verdict.ok ? 'pass' : 'REFUSE'}`);
  return { ...verdict, gpus };
}

module.exports = { ALLOW_SOFTWARE_FLAG, ALLOW_SOFTWARE_ENV, RENDERER_ALLOW_SOFTWARE_ARG, softwareGpuAllowed, applyGpuSwitches, ADAPTER_PROBE_SOURCE, evaluateAdapterProbe, listGpus, probeWindow };
