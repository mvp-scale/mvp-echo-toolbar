// A fake navigator.gpu for loader unit tests (stub ORT). Never a software adapter unless asked.
/** A device whose createBuffer / queue.submit exist (ort-device.ts counts them as proof that a session ran on it). */
export function fakeDevice(limits) {
  return { limits, destroy() {}, createBuffer: () => ({}), queue: { submit: () => {} } };
}
export function fakeGpu({ f16 = true, software = false, noAdapter = false, log = [] } = {}) {
  const limits = { maxStorageBufferBindingSize: 2147483644, maxBufferSize: 2147483648 };
  const adapter = {
    info: { vendor: software ? 'google' : 'nvidia', architecture: software ? 'swiftshader' : 'turing', description: software ? 'SwiftShader' : 'GeForce GTX 1650' },
    isFallbackAdapter: software, features: new Set(f16 ? ['shader-f16'] : []), limits,
    requestDevice: async (d) => { log.push(d); return fakeDevice(d?.requiredLimits ? { ...limits } : { maxStorageBufferBindingSize: 134217728, maxBufferSize: 268435456 }); },
  };
  return { requestAdapter: async () => (noAdapter ? null : adapter) };
}
export function installFakeGpu(opts) {
  const prev = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', { value: { gpu: fakeGpu(opts) }, configurable: true, writable: true });
  return () => { if (prev) Object.defineProperty(globalThis, 'navigator', prev); else delete globalThis.navigator; };
}
