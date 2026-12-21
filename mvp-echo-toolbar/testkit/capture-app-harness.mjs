/**
 * Runs the REAL CaptureApp under Node. React is replaced by the four hooks it
 * uses (no DOM: it renders nothing); Electron, the Worker and the sounds are
 * fakes. Effects run once, as at mount.
 */
import { register } from 'node:module';
import { format } from 'node:util';
import { FakeWorker, stubBrowserStorage } from './fake-worker.mjs';

const REACT = ['useRef', 'useState', 'useCallback', 'useEffect']
  .map((n) => `export const ${n} = (...a) => globalThis.__hooks.${n}(...a);`).join('') + 'export default {};';
const HOOKS = `export async function resolve(s, c, next) {
  if (s === 'react') return { url: 'data:text/javascript,' + encodeURIComponent(${JSON.stringify(REACT)}), shortCircuit: true };
  return next(s, c);
}`;
register(`data:text/javascript,${encodeURIComponent(HOOKS)}`);

const storage = stubBrowserStorage();
const { default: CaptureApp } = await import('../app/renderer/app/CaptureApp.tsx');
const { AudioCapture } = await import('../app/renderer/app/audio/AudioCapture.ts');
const { setDiagEnabled } = await import('../app/renderer/app/diag.ts');

export const settle = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)); };

/**
 * @param worker  called for each `new Worker()`; may throw.
 * @param api     overrides for window.electronAPI.
 * @param stored  localStorage contents at mount.
 * @param ipc     per-channel replacements for ipcRenderer.invoke.
 */
export async function mountCaptureApp({ worker = () => new FakeWorker(), api = {}, stored = {}, ipc = {} } = {}) {
  storage.clear();
  for (const [k, v] of Object.entries(stored)) storage.set(k, v);

  /** Every console line and every string sent to main's logs. */
  const logged = [];
  const original = {};
  for (const level of ['log', 'info', 'warn', 'error']) {
    original[level] = console[level];
    console[level] = (...args) => { logged.push(format(...args)); };
  }

  const handlers = {};
  const listen = (name) => (fn) => { handlers[name] = fn; return () => {}; };
  const tray = [];
  const electronAPI = {
    updateTrayState: (state, detail) => tray.push({ state, detail }),
    setRetryAvailable: async () => {},
    onRetryLastRecording: listen('retry'),
    onGlobalShortcutToggle: listen('toggle'),
    sendCountdownUpdate() {},
    startRecording() {},
    stopRecording() {},
    getAppVersion: async () => '0.0.0',
    copyToClipboard: async () => ({ success: true }),
    processAudio: async () => ({ success: true, text: '' }),
    webgpuStoreTranscription: async () => {},
    // What main answers for an offline model (registry.capabilitiesFor): windows, no measured speed.
    recordedCapabilities: async () => ({ success: true, streaming: false, recorded: null, xRealtime: null }),
    ...api,
  };
  const ipcRenderer = {
    invoke: async (channel, ...args) => {
      if (ipc[channel]) return ipc[channel](...args);
      if (channel === 'debug:renderer-log' || channel === 'diag:record') logged.push(`${channel} ${format(...args)}`);
      return channel === 'diag:enabled' ? true : undefined;
    },
    on: (channel, fn) => { handlers[channel] = fn; },
    removeListener() {},
  };
  globalThis.window = { electronAPI, electron: { ipcRenderer }, addEventListener() {}, removeEventListener() {} };
  globalThis.Worker = class { constructor() { return worker(); } };

  const values = [];
  const effects = [];
  const hold = (v) => { values.push(v); return v; };
  globalThis.__hooks = {
    useRef: (v) => hold({ current: v }),
    useState: (v) => [hold(typeof v === 'function' ? v() : v), () => {}],
    useCallback: (fn) => fn,
    useEffect: (fn) => effects.push(fn),
  };
  CaptureApp();
  const cleanups = effects.map((fn) => fn());
  await settle();

  const audio = values.find((v) => v?.current instanceof AudioCapture).current;
  const kept = values.find((v) => typeof v?.keep === 'function');
  const orchestrator = values.find((v) => typeof v?.current?.initialize === 'function').current;

  return {
    logged, tray, audio, kept, orchestrator, settle,
    /** A record arriving from main. */
    async engineState(state) { handlers['engine:state'](null, state); await settle(); },
    async retry() { handlers.retry(); await settle(); },
    async toggle() { handlers.toggle(); await settle(); },
    unmount() {
      // Deselect the GPU first, so a pending backoff retry does not start a load
      // (and its three-minute stall timer) after the test has finished.
      handlers['engine:state']?.(null, { rev: 99, engine: 'local', modelId: 'local-fast', status: 'unknown', gpu: 'ok' });
      for (const c of cleanups) if (typeof c === 'function') c();
      setDiagEnabled(false);
      Object.assign(console, original);
    },
  };
}
