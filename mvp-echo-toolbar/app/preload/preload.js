const { contextBridge, ipcRenderer } = require('electron');

console.log('MVP-Echo Toolbar: Preload script loaded');

// Expose APIs for both hidden capture window and popup window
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

  // Main -> capture window: the sound volume or mute setting was saved.
  onSoundSettings: (callback) => {
    ipcRenderer.removeAllListeners('sound:settings');
    ipcRenderer.on('sound:settings', (_event, data) => callback(data));
    return () => ipcRenderer.removeAllListeners('sound:settings');
  },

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
  ipcRenderer: {
    invoke: (channel, ...args) => {
      const validChannels = [
        'cloud:configure', 'cloud:test-connection', 'cloud:get-config',
        'engine:list-models', 'engine:switch-model', 'engine:get-state',
        'model:ensure',
        'debug:open-devtools', 'debug:renderer-log',
        'webgpu:check-availability', 'webgpu:model-status',
        'webgpu:model-ready', 'webgpu:download-progress',
        'webgpu:model-failed', 'webgpu:model-loaded', 'webgpu:backend',
        'diag:enabled', 'diag:record', 'diag:save-audio',
        'app-config:get', 'app-config:set', 'hotkey:get-status',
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
