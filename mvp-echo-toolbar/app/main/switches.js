/**
 * Off switches for automatic behaviour with no Windows evidence yet. This table
 * is the only list; _review/full-scan/switches.md describes it for people.
 *
 * Everything is ON by default. A switch is off when its flag is on the command
 * line, or its env var is set to anything non-empty, or the same is true of the
 * master. "Off" never loses audio and never deletes a file.
 *
 * Main asks switchOn() itself and forwards the off names to the renderer on its
 * argv (RENDERER_ARG), which the preload exposes before any page script runs.
 *
 * Not here on purpose: safety fixes (atomic writes, scrubbing, redaction,
 * never-prune rules) and deadlines that only turn "forever" into "unknown".
 */
const SWITCHES = Object.freeze({
  captureRecovery: {
    flag: '--no-capture-recovery', env: 'MVP_NO_CAPTURE_RECOVERY',
    off: 'A lost capture window is not rebuilt; the tray says recording is unavailable.',
  },
  quitWatchdog: {
    flag: '--no-quit-watchdog', env: 'MVP_NO_QUIT_WATCHDOG',
    off: 'A stalled quit is not forced.',
  },
  failedState: {
    flag: '--no-failed-state', env: 'MVP_NO_FAILED_STATE',
    off: "A failed model load or download reads as 'loading'.",
  },
  initRetryTimer: {
    flag: '--no-init-retry-timer', env: 'MVP_NO_INIT_RETRY_TIMER',
    off: 'No timer retries a failed model load. A later state update or hotkey press still can.',
  },
  strikeReset: {
    flag: '--no-strike-reset', env: 'MVP_NO_STRIKE_RESET',
    off: 'Five quiet minutes do not forgive failed loads. A new selection (and the hotkey re-grant) still does.',
  },
  hotkeyRegrant: {
    flag: '--no-hotkey-regrant', env: 'MVP_NO_HOTKEY_REGRANT',
    off: 'Once load retries are used up, a hotkey press grants no further attempt.',
  },
  gpuLossReload: {
    flag: '--no-gpu-loss-reload', env: 'MVP_NO_GPU_LOSS_RELOAD',
    off: 'A lost loaded model is reported, not reloaded, until a hotkey press or a new selection.',
  },
  modelPrune: {
    flag: '--no-model-prune', env: 'MVP_NO_MODEL_PRUNE',
    off: 'Superseded model files are kept, on disk and in the renderer cache.',
  },
  transcribeTeardown: {
    flag: '--no-transcribe-teardown', env: 'MVP_NO_TRANSCRIBE_TEARDOWN',
    off: 'Repeated transcription timeouts or device errors do not tear the GPU worker down.',
  },
  micSalvage: {
    flag: '--no-mic-salvage', env: 'MVP_NO_MIC_SALVAGE',
    off: 'After a mic loss the audio is held for "Retry last recording"; nothing is transcribed or copied unasked.',
  },
  downloadStallAbort: {
    flag: '--no-download-stall-abort', env: 'MVP_NO_DOWNLOAD_STALL_ABORT',
    off: "Main's model download is not aborted for going silent.",
  },
  quitKillChildren: {
    flag: '--no-quit-kill-children', env: 'MVP_NO_QUIT_KILL_CHILDREN',
    off: 'Quit does not end child processes.',
  },
  quitAbortDownloads: {
    flag: '--no-quit-abort-downloads', env: 'MVP_NO_QUIT_ABORT_DOWNLOADS',
    off: 'Quit does not abort downloads or remove their .part files.',
  },
  forceHighPerformanceGpu: {
    flag: '--no-force-high-performance-gpu', env: 'MVP_NO_FORCE_HIGH_PERFORMANCE_GPU',
    off: "Chromium's own GPU choice stands; on a hybrid laptop the integrated GPU may be picked (documented switch, untested for WebGPU in Electron 43).",
  },
  pressWarning: {
    flag: '--no-press-warning', env: 'MVP_NO_PRESS_WARNING',
    off: 'No warning when the capture window does not confirm a hotkey press (MP-05).',
  },
  panelNoFocus: {
    flag: '--no-panel-no-focus', env: 'MVP_NO_PANEL_NO_FOCUS',
    off: 'The live panel is an ordinary window: a click on it takes the focus, and typing waits until you click back into your app.',
  },
});

const ALL_OFF = Object.freeze({ flag: '--no-automatic', env: 'MVP_NO_AUTOMATIC' });

const RENDERER_ARG = '--mvp-switches-off=';

function switchOn(name, argv = process.argv, env = process.env) {
  if (!Object.hasOwn(SWITCHES, name)) throw new Error(`unknown switch: ${name}`);
  return ![ALL_OFF, SWITCHES[name]].some((s) => argv.includes(s.flag) || !!env[s.env]);
}

function switchesOff(argv = process.argv, env = process.env) {
  return Object.keys(SWITCHES).filter((name) => !switchOn(name, argv, env));
}

module.exports = { SWITCHES, ALL_OFF, RENDERER_ARG, switchOn, switchesOff };
