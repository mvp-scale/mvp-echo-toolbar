const { contextBridge, ipcRenderer } = require('electron');

console.log('MVP-Echo Toolbar: Preload script loaded');

// Expose APIs for both hidden capture window and popup window
// Main's console lines (start-up, state changes, errors), printed where Debug → Open
// console looks. console.info only: main forwards warnings and errors to its log.
ipcRenderer.on('log:console', (_event, line) => console.info(line));

contextBridge.exposeInMainWorld('electronAPI', {
  /**
   * ON by default since the loopback server was verified on Windows
   * (2026-08-17: source=disk, serving fp16 on 127.0.0.1, model loaded, no
   * re-download). `--no-model-store` is the way back to the hub path.
   */
  modelStoreEnabled: !process.argv.includes('--no-model-store'),
  /** Automatic behaviour switched off, as resolved by main (app/main/switches.js). */
  switchesOff: (process.argv.find((a) => a.startsWith('--mvp-switches-off=')) || '')
    .split('=').slice(1).join('').split(',').filter(Boolean),
  /** Test flag only: lets the GPU gate accept a software adapter (SwiftShader). Set by main from --allow-software-gpu. */
  allowSoftwareGpu: process.argv.includes('--mvp-allow-software-gpu'),
  /** GPU gate (wave 4): sentinel + per-machine record live in main (app/main/gpu-record.js). */
  gpuGate: {
    begin: (info) => ipcRenderer.invoke('gpu-gate:begin', info),
    finish: (r) => ipcRenderer.invoke('gpu-gate:finish', r),
    decide: (a) => ipcRenderer.invoke('gpu-gate:decide', a),
  },
  // Audio processing
  startRecording: (source) => ipcRenderer.invoke('start-recording', source),
  stopRecording: (source) => ipcRenderer.invoke('stop-recording', source),
  processAudio: (audioArray, options) => ipcRenderer.invoke('processAudio', audioArray, options),

  // Clipboard
  copyToClipboard: (text) => ipcRenderer.invoke('copy-to-clipboard', text),

  // Tray state updates (from hidden window)
  updateTrayState: (state, detail, isBaseline) =>
    ipcRenderer.invoke('tray:update-state', state, detail, isBaseline),

  // Global shortcut listener (hidden window)
  onGlobalShortcutToggle: (callback) => {
    ipcRenderer.removeAllListeners('global-shortcut-toggle');
    ipcRenderer.on('global-shortcut-toggle', (event, pressId) => {
      // Receipt first, whatever the window then does with the press (MP-05).
      ipcRenderer.invoke('capture:toggle-received', pressId)?.catch?.(() => {});
      callback(event);
    });
    return () => ipcRenderer.removeAllListeners('global-shortcut-toggle');
  },

  // Live transcribe (app/main/live-ipc.js documents every payload).
  // Main -> capture window: the live shortcut was pressed. Receipt first, as for dictation.
  onLiveShortcutToggle: (callback) => {
    ipcRenderer.removeAllListeners('live-shortcut-toggle');
    ipcRenderer.on('live-shortcut-toggle', (event, pressId) => {
      ipcRenderer.invoke('capture:toggle-received', pressId)?.catch?.(() => {});
      callback(event);
    });
    return () => ipcRenderer.removeAllListeners('live-shortcut-toggle');
  },
  // Main -> capture window: end the live session now (the live hotkey always means stop). No receipt: it is idempotent.
  onLiveShortcutStop: (callback) => {
    ipcRenderer.removeAllListeners('live-shortcut-stop');
    ipcRenderer.on('live-shortcut-stop', (event) => callback(event));
    return () => ipcRenderer.removeAllListeners('live-shortcut-stop');
  },
  // Capture -> main: one chunk of 16 kHz float PCM (CPU sidecar or remote models).
  liveTranscribeChunk: (buf, opts) => ipcRenderer.invoke('live:transcribe-chunk', buf, opts),
  // Capture -> main: can this model do live chunks over IPC?
  liveSupport: (modelId) => ipcRenderer.invoke('live:support', modelId),
  // Recorded: how a model decodes a recording (registry data, no waiting on anything else).
  recordedCapabilities: (modelId) => ipcRenderer.invoke('recorded:capabilities', modelId),
  // Capture -> main: session state and text for the live panel (never logged).
  liveUpdate: (update) => ipcRenderer.invoke('live:update', update),
  // Capture -> main: the microphone level, 0..1, for the live panel's meter.
  liveLevel: (value) => ipcRenderer.invoke('live:level', value),
  // Capture -> main: the microphone is live, the moment of the start sound (both keys).
  micReady: () => ipcRenderer.invoke('capture:mic-ready'),
  // Settings: the live panel goes back to its place by the clock.
  resetLivePanel: () => ipcRenderer.invoke('live-panel:reset-position'),
  // Popup: is the live key registered?
  getLiveHotkeyStatus: () => ipcRenderer.invoke('hotkey:get-live-status'),

  // Countdown: hidden window sends updates to main, which forwards to popup
  sendCountdownUpdate: (data) => ipcRenderer.invoke('countdown:update', data),

  // Countdown: popup listens for countdown updates from main
  onCountdownUpdate: (callback) => {
    ipcRenderer.removeAllListeners('countdown-update');
    ipcRenderer.on('countdown-update', (_event, data) => callback(data));
    return () => ipcRenderer.removeAllListeners('countdown-update');
  },

  // Popup: get last transcription
  getLastTranscription: () => ipcRenderer.invoke('get-last-transcription'),

  // Popup: listen for transcription updates
  onTranscriptionUpdated: (callback) => {
    ipcRenderer.removeAllListeners('transcription-updated');
    ipcRenderer.on('transcription-updated', (_event, data) => callback(data));
    return () => ipcRenderer.removeAllListeners('transcription-updated');
  },

  // Popup: hide
  hidePopup: () => ipcRenderer.invoke('popup:hide'),

  // Welcome screen
  setWelcomePreference: (pref) => ipcRenderer.invoke('welcome:set-preference', pref),
  closeWelcome: () => ipcRenderer.invoke('welcome:close'),

  // App info
  getAppVersion: () => ipcRenderer.invoke('app:get-version'),

  // Main -> capture window: the machine woke or was unlocked.
  onSystemResume: (callback) => {
    ipcRenderer.removeAllListeners('capture:system-resume');
    ipcRenderer.on('capture:system-resume', (_event, data) => callback(data));
    return () => ipcRenderer.removeAllListeners('capture:system-resume');
  },

  // Main -> capture window: the user chose "Retry last recording" in the tray.
  onRetryLastRecording: (callback) => {
    ipcRenderer.removeAllListeners('capture:retry-last');
    ipcRenderer.on('capture:retry-last', () => callback());
    return () => ipcRenderer.removeAllListeners('capture:retry-last');
  },

  // Capture window -> main: whether a failed recording is being held.
  setRetryAvailable: (available) => ipcRenderer.invoke('capture:retry-available', !!available),

  // WebGPU adapter -- transcription result from renderer-side inference
  webgpuStoreTranscription: (result) => ipcRenderer.invoke('webgpu:store-transcription', result),

  // WebGPU -- listen for orchestrator init request from main
  onWebgpuInitOrchestrator: (callback) => {
    ipcRenderer.removeAllListeners('webgpu:init-orchestrator');
    ipcRenderer.on('webgpu:init-orchestrator', () => callback());
    return () => ipcRenderer.removeAllListeners('webgpu:init-orchestrator');
  },

  // WebGPU -- main asks the window to load THIS model (the selection controller's
  // load proof): callback gets {modelId, jobId}. The window answers with
  // webgpu:model-ready / webgpu:model-failed, keyed by modelId.
  onWebgpuLoad: (callback) => {
    ipcRenderer.removeAllListeners('webgpu:load');
    ipcRenderer.on('webgpu:load', (_event, request) => callback(request));
    return () => ipcRenderer.removeAllListeners('webgpu:load');
  },

  // Diagnostics -- replay a saved WAV through the transcription pipeline
  onReplayAudio: (callback) => {
    ipcRenderer.removeAllListeners('diag:replay-audio');
    ipcRenderer.on('diag:replay-audio', (_event, buf) => callback(buf));
    return () => ipcRenderer.removeAllListeners('diag:replay-audio');
  },

  // WebGPU -- listen for a teardown request (user switched to a non-GPU engine)
  onWebgpuDisposeOrchestrator: (callback) => {
    ipcRenderer.removeAllListeners('webgpu:dispose-orchestrator');
    ipcRenderer.on('webgpu:dispose-orchestrator', () => callback());
    return () => ipcRenderer.removeAllListeners('webgpu:dispose-orchestrator');
  },
});

// Cloud configuration IPC (used by popup settings panel)
contextBridge.exposeInMainWorld('electron', {
  /**
   * The model picker (main: app/main/model-ipc.js). Every call answers
   * `{success, data, error, code}`; the two `on...` methods subscribe to pushes
   * and return an unsubscribe function.
   */
  model: {
    catalog: () => ipcRenderer.invoke('model:catalog'),
    install: (modelId, variant, opts) => ipcRenderer.invoke('model:install', modelId, variant, opts),
    cancel: (modelId, variant) => ipcRenderer.invoke('model:cancel', modelId, variant),
    remove: (modelId, variant) => ipcRenderer.invoke('model:remove', modelId, variant),
    // THE one action: main downloads, verifies, load-proves and only then switches.
    // Answers `{accepted, jobId}` or `{accepted: false, code, reason}` (flat, not wrapped).
    select: (modelId) => ipcRenderer.invoke('model:select', modelId),
    // The current `model:selection` payload (a remounted panel asks once).
    selection: () => ipcRenderer.invoke('model:get-selection'),
    onSelection: (callback) => {
      const listener = (_event, data) => callback(data);
      ipcRenderer.on('model:selection', listener);
      return () => ipcRenderer.removeListener('model:selection', listener);
    },
    onCatalogChanged: (callback) => {
      const listener = (_event, data) => callback(data);
      ipcRenderer.on('model:catalog-changed', listener);
      return () => ipcRenderer.removeListener('model:catalog-changed', listener);
    },
    onInstallProgress: (callback) => {
      const listener = (_event, data) => callback(data);
      ipcRenderer.on('model:install-progress', listener);
      return () => ipcRenderer.removeListener('model:install-progress', listener);
    },
  },
  ipcRenderer: {
    invoke: (channel, ...args) => {
      const validChannels = [
        'cloud:configure', 'cloud:test-connection', 'cloud:get-config',
        'engine:get-state',
        'model:ensure',
        'model:catalog', 'model:install', 'model:cancel', 'model:remove', 'model:select', 'model:get-selection',
        'app:get-version', 'app:get-paths', 'popup:set-height',
        'debug:open-devtools', 'debug:renderer-log', 'debug:save-log', 'notice:get',
        'webgpu:check-availability',
        'webgpu:model-ready', 'webgpu:download-progress',
        'webgpu:model-failed', 'webgpu:model-loaded', 'webgpu:backend',
        'diag:enabled', 'diag:record', 'diag:save-audio',
        'app-config:get', 'app-config:set', 'hotkey:get-status', 'hotkey:get-live-status',
      ];
      if (validChannels.includes(channel)) {
        return ipcRenderer.invoke(channel, ...args);
      }
      // Fail loudly. With no else branch this fell off the end and resolved to
      // undefined, which every consumer reads as "no config yet" — so a typo'd
      // or newly added channel looked like an empty response instead of a
      // mistake. test/ipc-contract.test.js keeps the allowlist in sync with the
      // registered handlers, so reaching this is a genuine bug, not a config gap.
      throw new Error(`IPC channel not allowed: ${channel}`);
    },
    on: (channel, callback) => {
      ipcRenderer.on(channel, callback);
    },
    removeListener: (channel, callback) => {
      ipcRenderer.removeListener(channel, callback);
    },
  }
});
