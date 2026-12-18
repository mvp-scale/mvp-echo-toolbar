/**
 * The ONE place a WebGPU device is created for ONNX Runtime Web (wave 4, lane P owns this file).
 * Every GPU loader that creates its own sessions goes through `gpuSessionOptions`; no loader calls
 * `requestDevice` itself. Fail loudly: no adapter, a software adapter (unless the test flag is on), or a
 * rejected device all THROW with a plain reason. Nothing here falls back to wasm.
 *
 * Contract used by lane Q (loaders): `const dev = await acquireOrtDevice(); ort.InferenceSession.create(bytes,
 * { ...gpuSessionOptions(dev), graphOptimizationLevel:'all' })`. `limitsMode:'default'` exists only for the
 * differential canary (A2 detector): the same load with the spec-default limits.
 */
export type LimitsMode = 'adapter-max' | 'default';

export interface AdapterFacts {
  vendor: string; architecture: string; description: string; fallback: boolean | null;
  features: string[];
  limits: { maxStorageBufferBindingSize: number; maxBufferSize: number };
}

export interface OrtDevice {
  device: any;
  adapter: AdapterFacts;
  limitsMode: LimitsMode;
  /** Limits the device was really created with (read back from device.limits). */
  grantedLimits: { maxStorageBufferBindingSize: number; maxBufferSize: number };
  shaderF16: boolean;
  /** Counters on THIS device. ORT 1.30.0 does not set `ort.env.webgpu.device` when handed a device, so use `deviceUsage` to prove a session ran on it. */
  usage: { buffers: number; submits: number };
}

/** Features ORT 1.30.0 asks for itself (measured on the rig, ortRequestDesc); we ask for the same ones the adapter has. */
const ORT_FEATURES = ['shader-f16', 'subgroups', 'subgroup-size-control', 'timestamp-query'];
/** Limits ORT 1.30.0 raises to the adapter's value on its own device (measured). adapter-max mode requests the adapter's value for each. */
const ORT_LIMIT_KEYS = ['maxBindGroups', 'maxStorageBuffersPerShaderStage', 'maxStorageBufferBindingSize', 'maxBufferSize',
  'maxComputeWorkgroupStorageSize', 'maxComputeInvocationsPerWorkgroup', 'maxComputeWorkgroupSizeX', 'maxComputeWorkgroupSizeY',
  'maxComputeWorkgroupSizeZ', 'maxComputeWorkgroupsPerDimension'];

/** Test flag: SwiftShader/software adapters are refused unless this is on (verify-rows, app-check, gpu-lab --software). */
export function setAllowSoftwareGpu(on: boolean): void { (globalThis as any).__mvpAllowSoftwareGpu = !!on; }
export function softwareGpuAllowed(): boolean { return (globalThis as any).__mvpAllowSoftwareGpu === true; }

export function readAdapterFacts(adapter: any): AdapterFacts {
  const info = adapter.info ?? {};
  return {
    vendor: String(info.vendor ?? ''), architecture: String(info.architecture ?? ''),
    description: String(info.description ?? info.device ?? ''),
    fallback: typeof adapter.isFallbackAdapter === 'boolean' ? adapter.isFallbackAdapter
      : typeof info.isFallbackAdapter === 'boolean' ? info.isFallbackAdapter : null,
    features: [...adapter.features].map(String).sort(),
    limits: { maxStorageBufferBindingSize: adapter.limits.maxStorageBufferBindingSize, maxBufferSize: adapter.limits.maxBufferSize },
  };
}

/** True for a software rasteriser: the fallback flag, or the SwiftShader/llvmpipe/WARP names. */
export function isSoftwareAdapter(f: AdapterFacts): boolean {
  if (f.fallback === true) return true;
  return /swiftshader|llvmpipe|software|microsoft basic render|\bwarp\b/i.test(`${f.vendor} ${f.architecture} ${f.description}`);
}

export async function acquireOrtDevice(opts: { limitsMode?: LimitsMode; gpu?: any } = {}): Promise<OrtDevice> {
  const gpu = opts.gpu ?? (globalThis as any).navigator?.gpu;
  if (!gpu) throw new Error('GPU unavailable: this window has no WebGPU (navigator.gpu is missing)');
  const adapter = await gpu.requestAdapter({ powerPreference: 'high-performance' });
  if (!adapter) throw new Error('GPU unavailable: no WebGPU adapter was returned');
  const facts = readAdapterFacts(adapter);
  if (isSoftwareAdapter(facts) && !softwareGpuAllowed()) {
    throw new Error(`GPU unavailable: the only adapter is a software renderer (${facts.description || facts.vendor || 'unnamed'}); a GPU row will not run on it`);
  }
  const limitsMode = opts.limitsMode ?? 'adapter-max';
  const shaderF16 = facts.features.includes('shader-f16');
  // A device we create must not be poorer than the one ORT would make: same features, same raised limits.
  const desc: any = { requiredFeatures: ORT_FEATURES.filter((f) => facts.features.includes(f)) };
  if (limitsMode === 'adapter-max') {
    desc.requiredLimits = {};
    for (const k of ORT_LIMIT_KEYS) if (typeof adapter.limits[k] === 'number') desc.requiredLimits[k] = adapter.limits[k];
  }
  let device: any;
  try { device = await adapter.requestDevice(desc); } catch (e: any) {
    throw new Error(`GPU unavailable: the adapter refused the device (${limitsMode} limits): ${String(e?.message ?? e).slice(0, 200)}`);
  }
  const usage = { buffers: 0, submits: 0 };
  const cb = device.createBuffer.bind(device); device.createBuffer = (d: any) => { usage.buffers++; return cb(d); };
  const qs = device.queue.submit.bind(device.queue); device.queue.submit = (c: any) => { usage.submits++; return qs(c); };
  return {
    usage, device, adapter: facts, limitsMode, shaderF16,
    grantedLimits: { maxStorageBufferBindingSize: device.limits.maxStorageBufferBindingSize, maxBufferSize: device.limits.maxBufferSize },
  };
}

/** The ORT session options that put a session on THIS device (documented `WebGpuExecutionProviderOption.device`). */
export function gpuSessionOptions(dev: OrtDevice): { executionProviders: Array<{ name: 'webgpu'; device: any }> } {
  return { executionProviders: [{ name: 'webgpu', device: dev.device }] };
}

export function releaseOrtDevice(dev: OrtDevice | null): void { try { dev?.device?.destroy?.(); } catch { /* best effort */ } }

/**
 * Proof that a session really ran on OUR device (ORT-Web 1.30.0 leaves `ort.env.webgpu.device` unset when
 * given one, so the old env check would wrongly read "not on the GPU"). Call after a warm-up run.
 * Throws when the device saw no buffers or submits: the session is not on the GPU.
 */
export function assertSessionOnDevice(dev: OrtDevice, what: string): void {
  if (dev.usage.buffers === 0 || dev.usage.submits === 0) {
    throw new Error(`webgpu was requested for ${what} but the GPU device saw no work (buffers=${dev.usage.buffers}, submits=${dev.usage.submits}); refusing to report a GPU run`);
  }
}
