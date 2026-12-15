const { app, BrowserWindow, ipcMain, globalShortcut, screen, session, clipboard, net } = require('electron');
const path = require('path');
const os = require('os');
const fs = require('fs');

const { EngineManager } = require('../stt/engine-manager');
const TrayManager = require('./tray-manager');
const { log, clearLog, getLogPath, flushSync } = require('./logger');
const { ensureModel, modelDir, isComplete, pruneAfterLoad } = require('./model-store');
const { createModelServer } = require('./model-server');
const { DEADLINES, withDeadline, ensureFailure } = require('../stt/deadlines');
const { waitForWindowReady } = require('./window-ready');
const { mark, sinceStart } = require('./timing');
const { abortAllDownloads } = require('./model-downloader');
const { killAllChildren } = require('./child-registry');
const { switchOn, switchesOff, RENDERER_ARG } = require('./switches');
const { writeJsonAtomic, readJsonWithBackup } = require('../stt/atomic-json');
const { loadConfigJson } = require('../stt/config-store');
const {
  UNRESPONSIVE_RECOVERY_MS, QUIT_WATCHDOG_MS,
  createRebuildBudget, invalidConfigKeys, sanitizeAppConfig, registerShortcut, shortcutDisplayLabel,
} = require('./lifecycle');

const logPath = getLogPath();
/** The loopback model server. Created at app-ready, bound lazily on first use. */
let modelServer = null;
/** True while a background prefetch is moving bytes. */
let prefetchInFlight = false;

// ── Diagnostics flag ──
// OFF by default (clean, quiet console). Enable at launch with either:
//   "MVP-Echo Toolbar.exe" --diag      (CLI arg)
//   set MVP_DEBUG=1 && "MVP-Echo Toolbar.exe"   (env var, reliable for portable)
// When on, the renderer streams one structured fingerprint line per recording to
// a dedicated diagnostics file (separate from the general debug log).
const DIAG_ENABLED = process.argv.includes('--diag') || !!process.env.MVP_DEBUG;

// ── GPU model files served from disk, over loopback ──
//
// parakeet hands onnxruntime a URL and ORT fetches it, so serving the files
// ourselves is what lets them live on disk instead of in IndexedDB — which was
// observed losing a healthy 2.3GB copy between two inits thirty seconds apart.
//
// This was a `model://` custom protocol and that CANNOT work, whatever
// privileges it is registered with: Chromium refuses a cross-origin fetch from
// a `file://` document to any scheme outside chrome / chrome-extension /
// chrome-untrusted / data / http / https, and the initiator-origin check runs
// before `supportFetchAPI` is ever consulted. `http://127.0.0.1` is on that
// list, so the fix is a loopback server and nothing else changes — same files,
// same manifest, same downloader, different URL shape. See model-server.js for
// the measured evidence.

// ── Cross-origin isolation toggle ──
// OFF by default since 3.1.0. On via --coi / MVP_COI=1.
//
// Isolation genuinely works on file:// under Chromium 120 (measured:
// crossOriginIsolated true, SharedArrayBuffer live, 16 cores), and it bought
// multi-threaded WASM decode. But Chromium 150 enforces COEP's
// "worker initialization" check on the module worker, and under file:// the
// document and the worker chunk are separate opaque origins -- so the worker is
// blocked, the orchestrator never becomes ready, and the hotkey dies. On
// Electron 43 you can have a working worker or 16-thread decode, not both,
// until the renderer moves off file:// to a real origin (plan phase 3).
//
// Off is the correct default meanwhile: a slower transcription beats an app
// that cannot record. Every release before 3.0.28 already decoded
// single-threaded, and typical recordings are 1-8s where the difference is tens
// of milliseconds. Nothing in app/ reads crossOriginIsolated or
// SharedArrayBuffer, and parakeet's threading fallback is a warning, not a
// crash.
const COI_ENABLED = process.argv.includes('--coi') || !!process.env.MVP_COI;

// ── SharedArrayBuffer switch (experimental, plan item 14) ──
// Chromium can expose SharedArrayBuffer without cross-origin isolation. With
// COEP off there is no worker block left to lift, and parakeet gates its
// threaded path on SharedArrayBuffer existing rather than on
// crossOriginIsolated -- so this may restore multi-threaded decode with no
// origin change at all.
//
// Flag-gated rather than on by default: it relaxes a Spectre mitigation, and
// whether Chromium 150 still honours the switch is unverified. Turn it on with
// --sab / MVP_SAB=1, measure, then decide.
const SAB_SWITCH = process.argv.includes('--sab') || !!process.env.MVP_SAB;
if (SAB_SWITCH) {
  app.commandLine.appendSwitch('enable-features', 'SharedArrayBuffer');
}

// ── Replay mode ──
// --replay=<path-to.wav> pushes a saved recording through the real
// transcription pipeline instead of the microphone. Deterministic: the same
// bytes and the same model every run, so a difference in output is the code
// change and not how the sentence was read.
function parseReplayArg(argv) {
  const arg = (argv || []).find((a) => typeof a === 'string' && a.startsWith('--replay='));
  return arg ? arg.slice('--replay='.length).replace(/^"|"$/g, '') : null;
}
const REPLAY_PATH = parseReplayArg(process.argv);
const diagPath = path.join(os.tmpdir(), 'mvp-echo-diagnostics.log');

// ── Global crash safety ──
// Without these, an uncaught error or rejected promise in any async path
// silently kills the main process (no dialog, no log). We log and KEEP RUNNING:
// for a resident tray utility, one stray async throw shouldn't take down voice
// capture. (Recoverability is handled per-subsystem, e.g. renderer-crash below.)
process.on('uncaughtException', (err) => {
  log(`UNCAUGHT EXCEPTION: ${err && err.stack ? err.stack : err}`);
});
process.on('unhandledRejection', (reason) => {
  log(`UNHANDLED REJECTION: ${reason && reason.stack ? reason.stack : reason}`);
});

// ── App Config (configurable keybind) ──

const DEFAULT_SHORTCUT = 'CommandOrControl+Alt+Z';

/** @returns {{config: object, source: string}} `source` as in readJsonWithBackup. */
function readAppConfig() {
  const configPath = path.join(app.getPath('userData'), 'app-config.json');
  const defaults = {
    shortcut: DEFAULT_SHORTCUT, micReadinessMode: 'keep-ready', micIdleReleaseMs: 30000,
    soundVolume: 100, soundMuted: false,
  };

  // A damaged file is copied aside first: the next save replaces it.
  const { value, source } = loadConfigJson(configPath, 'app-config.json');
  if (value) {
    // Merge with defaults so new keys are always present
    const { config, invalid } = sanitizeAppConfig(value, defaults);
    if (invalid.length) log(`app-config.json: invalid value for ${invalid.join(', ')}; using the default`);
    log('Loaded app config: ' + JSON.stringify(config));
    return { config, source };
  }
  // Only a missing file gets the defaults written.
  if (source !== 'missing') return { config: defaults, source };

  // Create default config file
  try {
    writeJsonAtomic(configPath, defaults);
    log('Created default app-config.json');
  } catch (e) {
    log('Failed to write default app-config.json: ' + e.message);
  }

  return { config: defaults, source };
}

function loadAppConfig() {
  return readAppConfig().config;
}

// ── Single Instance Lock ──
// Prevent multiple instances. If a second copy launches, focus the existing one.
const gotTheLock = app.requestSingleInstanceLock();

if (!gotTheLock) {
  log('MVP-Echo Toolbar: Another instance is already running. Exiting.');
  app.quit();
  // Stop the rest of this module from initializing (tray, shortcuts, windows,
  // IPC) on a process that is already tearing down. Module-scope return is
  // valid here — Electron wraps main modules in the CommonJS function wrapper.
  return;
}

// Everything below the lock check. A second launch used to clear the running
// instance's log and delete its in-flight recording before finding out it was
// second (MP-09).
const engineManager = new EngineManager();
const trayManager = new TrayManager();

// ── Startup Cleanup (Boy Scout: leave no trace) ──

// Fresh log file each session
clearLog();

// Sweep orphaned audio temp files from previous sessions
try {
  const tmpDir = os.tmpdir();
  const orphans = fs.readdirSync(tmpDir).filter(f => f.startsWith('mvp-echo-audio-') && f.endsWith('.webm'));
  if (orphans.length > 0) {
    orphans.forEach(f => {
      try { fs.unlinkSync(path.join(tmpDir, f)); } catch (_e) { /* ignore */ }
    });
  }
} catch (_e) { /* ignore */ }

log(`MVP-Echo Toolbar: Starting, log file: ${logPath}`);
// Print where config actually lands. engine-state.json was reported missing
// from %APPDATA%\mvp-echo-toolbar while the legacy configs were being READ from
// there successfully — a contradiction that no amount of reasoning at a
// distance resolved, so the app now states the path it resolves.
log(`MVP-Echo Toolbar: userData = ${app.getPath('userData')}`);

// Diagnostics: announce status + start a fresh diagnostics file when enabled.
if (DIAG_ENABLED) {
  try { fs.writeFileSync(diagPath, `# MVP-Echo diagnostics — session start ${new Date().toISOString()}\n`); } catch (_e) { /* ignore */ }
  log(`MVP-Echo Toolbar: DIAGNOSTICS ON → ${diagPath}`);
} else {
  log('MVP-Echo Toolbar: diagnostics OFF (launch with --diag or MVP_DEBUG=1 to enable)');
}


app.on('second-instance', (_event, argv) => {
  // A second launch carrying --replay is a test command, not a request to show
  // the UI: forward it to the already-running instance instead of quitting
  // silently. Without this, replay only ever worked on a cold start.
  const replayPath = parseReplayArg(argv);
  if (replayPath) {
    log('MVP-Echo Toolbar: Second instance requested replay.');
    triggerReplay(replayPath);
    return;
  }
  log('MVP-Echo Toolbar: Second instance detected, showing popup.');
  // Double-clicking the exe is what a user does when the hotkey seems dead.
  verifyHotkey('second launch');
  togglePopup();
});

let hiddenWindow = null;
let popupWindow = null;
let shortcutActive = false;
let countdownActive = false;

/** True once EngineManager has finished initializing. */
let engineInitialized = false;
/** True when startup ended in a terminal failure (no retry is pending). */
let startupFailed = false;
/** Set while startup is waiting for a capture window after the first wait gave up. */
let onLateCaptureUp = null;
/**
 * The capture window: 'loading' until its page is up, 'dead' when it is gone and
 * will not be rebuilt for now. The hotkey needs this to be 'up' as well as the
 * engine initialized (MP-05).
 */
let captureState = 'loading';
/** True from before-quit on. Nothing is created or recovered after that. */
let quitting = false;
/** { accelerator, handler } once startup has chosen them. */
let hotkey = null;

// ── Automatic behaviour. Off switches: ./switches.js ──
const flagSet = (flag, env) => process.argv.includes(flag) || !!process.env[env];
const offAtStartup = switchesOff();
log(`Automatic behaviour switches: ${offAtStartup.length ? `OFF: ${offAtStartup.join(', ')}` : 'all on'}`);
// Rebuilding a lost capture window, at most 3 times per 10 minutes.
const CAPTURE_RECOVERY_ENABLED = switchOn('captureRecovery');
// Opt-in: crash and rebuild a capture window that stays unresponsive. Off by
// default because a busy renderer on a slow machine can look hung.
const RECOVER_UNRESPONSIVE = flagSet('--recover-unresponsive', 'MVP_RECOVER_UNRESPONSIVE');
// Forcing the process out when a quit stalls.
const QUIT_WATCHDOG_ENABLED = switchOn('quitWatchdog');
// The 'failed' state after a model load or download fails. Off: such a failure
// reads as 'loading', as it did before.
engineManager.failedStateEnabled = switchOn('failedState');
const rebuildBudget = createRebuildBudget();

const isAlive = (win) => !!win && !win.isDestroyed();

function getPreloadPath() {
  return path.resolve(__dirname, '../preload/preload.js');
}

/**
 * CLI flags the PRELOAD needs, forwarded explicitly.
 *
 * The preload runs in the RENDERER process, whose command line is Chromium's,
 * not the app's — measured: main sees `--model-store`, the preload sees
 * `--type=renderer --enable-crash-reporter=... --user-data-dir=...`. So
 * `process.argv.includes('--model-store')` inside preload.js was ALWAYS false,
 * in dev and packaged alike. The on-disk model store therefore had no working
 * way to be switched on at all, and every run silently took the hub path.
 *
 * `--diag` never hit this because it is answered over IPC (`diag:enabled`),
 * which is why one flag worked and the other quietly did not.
 *
 * additionalArguments is the documented way to put a value on the renderer's
 * own argv. test/renderer-flags.test.js keeps this list in step with whatever
 * the preload actually reads.
 */
function rendererFlags() {
  const flags = process.argv.includes('--no-model-store') ? ['--no-model-store'] : [];
  return offAtStartup.length ? [...flags, RENDERER_ARG + offAtStartup.join(',')] : flags;
}

/**
 * Should windows load from the Vite dev server rather than the built bundle?
 *
 * Both conditions are required:
 *   - NODE_ENV alone is an inheritable env var, so a PACKAGED exe launched from
 *     a shell that exports NODE_ENV=development would try to reach a dev server
 *     that isn't running and render a blank window with no error.
 *   - app.isPackaged alone is also wrong: `npm start` runs UNPACKAGED against an
 *     already-built dist/renderer, and would be misrouted to the dev server.
 */
function shouldUseDevServer() {
  return !app.isPackaged && process.env.NODE_ENV === 'development';
}

/**
 * Wait for a window's first load to settle, bounded.
 *
 * The previous version awaited a bare did-finish-load with no failure path and
 * no timeout: if the renderer failed to load, startup hung forever, the engine
 * was never initialized, and the tray sat looking healthy while recording was
 * silently dead. Resolves with a status object rather than rejecting so the
 * caller can branch explicitly.
 *
 * @returns {Promise<{ok: boolean, reason?: string}>}
 */
function waitForFirstLoad(win, timeoutMs = 15000) {
  return new Promise((resolve) => {
    if (!win || win.isDestroyed()) {
      resolve({ ok: false, reason: 'window destroyed before load' });
      return;
    }
    if (!win.webContents.isLoading()) {
      resolve({ ok: true });
      return;
    }

    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      win.webContents.removeListener('did-finish-load', onLoad);
      win.webContents.removeListener('did-fail-load', onFail);
      resolve(result);
    };

    const onLoad = () => finish({ ok: true });
    const onFail = (_event, errorCode, errorDescription, _url, isMainFrame) => {
      // Subframe failures don't stop the page. ERR_ABORTED (-3) is what a
      // superseded navigation reports and is not a real failure either.
      if (!isMainFrame || errorCode === -3) return;
      finish({ ok: false, reason: `did-fail-load ${errorCode}: ${errorDescription}` });
    };
    const timer = setTimeout(
      () => finish({ ok: false, reason: `no load event within ${timeoutMs}ms` }),
      timeoutMs,
    );

    win.webContents.on('did-finish-load', onLoad);
    win.webContents.on('did-fail-load', onFail);
  });
}

/**
 * Read a WAV off disk and hand it to the capture window for transcription.
 * The renderer waits for the model itself, so this does not need to.
 */
function triggerReplay(filePath) {
  if (!hiddenWindow || hiddenWindow.isDestroyed()) {
    log(`Replay FAILED: capture window not available`);
    return;
  }
  try {
    const bytes = fs.readFileSync(filePath);
    log(`Replay: sending ${filePath} (${bytes.length} bytes) to the capture window`);
    hiddenWindow.webContents.send(
      'diag:replay-audio',
      bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
    );
  } catch (e) {
    log(`Replay FAILED to read ${filePath}: ${e && e.message}`);
  }
}

/**
 * Deny navigation and window.open for a window.
 *
 * The preload script stays attached to a webContents for its lifetime, not just
 * the first load — so if one of these windows were ever navigated elsewhere,
 * the whole IPC surface (config writes, clipboard, the mic pipeline) would come
 * with it. Nothing here has a legitimate reason to navigate or open a window.
 */
function lockNavigation(win) {
  win.webContents.on('will-navigate', (event, url) => {
    log(`Blocked navigation attempt to ${url}`);
    event.preventDefault();
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    log(`Blocked window.open to ${url}`);
    return { action: 'deny' };
  });
}

/**
 * Forward a window's console warnings and errors into the debug log.
 *
 * Two gaps this closes. First, only the hidden capture window has a console
 * shim — Settings and the welcome screen end every failure path at a bare
 * console.error in a window nothing was listening to, so those failures went
 * nowhere at all. Second, and the reason this exists even for the shimmed
 * window: messages generated by the browser itself never pass through a shim.
 * A COEP violation or a blocked worker script is reported by Chromium, not by
 * app code, so it is structurally invisible to console forwarding done inside
 * the renderer. That is what made the Electron 43 failure so hard to see.
 *
 * Only warn and error are forwarded — info/debug would flood the file. Lines
 * are tagged with the window so a duplicate of the hidden window's own shim
 * output is identifiable rather than confusing.
 */
function forwardConsole(win, label) {
  win.webContents.on('console-message', (...args) => {
    // Electron 35 replaced the positional (event, level, message, line, source)
    // signature with a single event object carrying those as properties. Duck-
    // type so one build works on both 28 and 43 during the migration.
    const e = args[0] || {};
    const isNewShape = e.message !== undefined;
    const level = isNewShape ? e.level : args[1];
    const message = isNewShape ? e.message : args[2];
    const line = isNewShape ? e.lineNumber : args[3];
    const source = isNewShape ? e.sourceId : args[4];

    // Old shape used integers (2 = warning, 3 = error); new shape uses strings.
    const isWarnOrError =
      typeof level === 'string' ? (level === 'warning' || level === 'error') : (level >= 2);
    if (!isWarnOrError) return;

    const where = source ? ` (${source}:${line})` : '';
    log(`[console:${label}:${level}] ${message}${where}`);
  });
}

/**
 * Observe a hung renderer. Logged always; `onStillHung` runs only under
 * --recover-unresponsive and only if it never responds in the meantime.
 */
function watchResponsiveness(win, label, onStillHung) {
  let timer = null;
  const disarm = () => { clearTimeout(timer); timer = null; };
  win.webContents.on('unresponsive', () => {
    log(`${label} window unresponsive`);
    if (!onStillHung || !RECOVER_UNRESPONSIVE || timer) return;
    timer = setTimeout(() => { timer = null; onStillHung(); }, UNRESPONSIVE_RECOVERY_MS);
  });
  win.webContents.on('responsive', () => {
    log(`${label} window responsive again`);
    disarm();
  });
  win.on('closed', disarm);
}

/** What goes with the capture renderer when it is lost or deliberately destroyed. */
/** Presses sent to the capture window and not yet confirmed: id -> timer. */
const unconfirmedPresses = new Map();
/** Presses whose deadline passed, so a late receipt can be told apart. */
const overduePresses = new Set();
let pressSeq = 0;
/** What the tray showed when the press warning went over it. */
let coveredByPressWarning = null;

function forgetPresses() {
  for (const timer of unconfirmedPresses.values()) clearTimeout(timer);
  unconfirmedPresses.clear();
  overduePresses.clear();
}

/**
 * A send into a hung page, or one with no listener yet, vanishes silently. This
 * only says so. No resend: the press may still arrive, and a second copy would
 * toggle recording twice. No rebuild: a busy window can merely be slow.
 */
function sendToggle(win) {
  const id = ++pressSeq;
  if (!switchOn('pressWarning')) {
    win.webContents.send('global-shortcut-toggle', id);
    return;
  }
  unconfirmedPresses.set(id, setTimeout(() => {
    unconfirmedPresses.delete(id);
    if (quitting || hiddenWindow !== win) return;
    overduePresses.add(id);
    log(`Hotkey press ${id} not confirmed by the capture window within ${DEADLINES.HOTKEY_RECEIPT_MS}ms - ` +
        'it may be lost. Not resending.');
    // A second warning must not record the first one as what it covers.
    if (trayManager.detail !== TrayManager.DETAILS.pressUnconfirmed) {
      coveredByPressWarning = { state: trayManager.state, detail: trayManager.detail };
    }
    trayManager.setState('error', TrayManager.DETAILS.pressUnconfirmed);
  }, DEADLINES.HOTKEY_RECEIPT_MS));
  win.webContents.send('global-shortcut-toggle', id);
}

function confirmPress(id) {
  clearTimeout(unconfirmedPresses.get(id));
  unconfirmedPresses.delete(id);
  if (!overduePresses.delete(id)) return;
  log(`Hotkey press ${id} confirmed late`);
  // Only our own warning is taken down, back to what it covered: the window may
  // still be busy, and it does not resend a state it believes is showing.
  if (trayManager.detail !== TrayManager.DETAILS.pressUnconfirmed) return;
  trayManager.setState(coveredByPressWarning.state, coveredByPressWarning.detail);
}

function forgetCaptureRenderer() {
  // Its presses go with it; the loss has its own message.
  forgetPresses();
  // Only that renderer could end a countdown; left set, it disables the popup's
  // hide-on-blur for the rest of the session.
  countdownActive = false;
  // A held recording lived in its memory.
  trayManager.setRetryAvailable(false);
  trayManager.resetBaseline();
  // It can no longer report the GPU model as gone, so the record is told here.
  try { engineManager.noteRendererLost(); } catch (e) { log('noteRendererLost failed:', e); }
}

/** Destroy the capture window without its events being mistaken for a new loss. */
function discardCaptureWindow() {
  const old = hiddenWindow;
  hiddenWindow = null;
  if (isAlive(old)) old.destroy();
}

/**
 * Replace a lost capture window, within the budget. When it will not, the tray
 * says so: it used to say "Ready" with nothing left to record with (MP-04).
 *
 * @returns {boolean} whether a new window is on its way
 */
function recoverCaptureWindow(why, { recreate = true } = {}) {
  if (quitting) return false;
  forgetCaptureRenderer();
  discardCaptureWindow();

  const allowed = recreate && CAPTURE_RECOVERY_ENABLED && rebuildBudget.take();
  if (!allowed) {
    captureState = 'dead';
    trayManager.setState('error', TrayManager.DETAILS.captureLost);
    const cause = !recreate ? 'it exited cleanly'
      : !CAPTURE_RECOVERY_ENABLED ? 'capture recovery is switched off'
        : 'too many rebuilds in the last 10 minutes';
    log(`Capture window lost (${why}) - not recreating it: ${cause}. Recording is unavailable; ` +
        'restart the app if it does not come back.');
    return false;
  }

  log(`Capture window lost (${why}) - recreating it`);
  captureState = 'loading';
  trayManager.setState('starting');
  createHiddenWindow();
  return true;
}

/** Re-register the hotkey if this app no longer holds it (MP-06). */
function verifyHotkey(why) {
  if (!hotkey || quitting) return;
  const { accelerator, handler } = hotkey;
  if (globalShortcut.isRegistered(accelerator)) {
    trayManager.setHotkeyProblem(null);
    return;
  }
  let restored = false;
  try { restored = !!globalShortcut.register(accelerator, handler); } catch (e) { log('Hotkey re-registration threw:', e); }
  trayManager.setHotkeyProblem(restored ? null : shortcutDisplayLabel(accelerator));
  log(restored
    ? `Global shortcut ${shortcutDisplayLabel(accelerator)} registered (${why})`
    : `Global shortcut ${shortcutDisplayLabel(accelerator)} still unavailable (${why}) - another application may be using it`);
}

/** After an event that can silently break a tray app, check what must still be true. */
function healthCheck(why) {
  if (quitting) return;
  verifyHotkey(why);
  if (engineInitialized && (captureState === 'dead' || !isAlive(hiddenWindow))) {
    recoverCaptureWindow(`${why} health check`);
  }
  const record = engineManager.state;
  log(`Health after ${why}: hotkey=${!!hotkey && globalShortcut.isRegistered(hotkey.accelerator)} ` +
      `capture=${captureState} engine=${record?.engine ?? 'unknown'} status=${record?.status ?? 'unknown'}`);
}

/** Sleep, lock and process deaths (MP-12). powerMonitor needs the app ready. */
function watchSystemEvents() {
  const { powerMonitor } = require('electron');
  for (const event of ['suspend', 'lock-screen']) {
    powerMonitor.on(event, () => log(`System ${event}`));
  }
  for (const reason of ['resume', 'unlock-screen']) {
    powerMonitor.on(reason, () => {
      log(`System ${reason}`);
      if (quitting) return;
      healthCheck(reason);
      // Only sleep makes the renderer rebuild its audio engine; a lock does not.
      if (reason === 'resume' && captureState === 'up' && isAlive(hiddenWindow)) {
        hiddenWindow.webContents.send('capture:system-resume', { reason });
      }
    });
  }
  // Chromium restarts its own GPU and utility processes. This only records the
  // death and checks the app; it makes no judgement about what the GPU can do.
  app.on('child-process-gone', (_event, details) => {
    log(`Child process gone: type=${details.type} reason=${details.reason} ` +
        `exitCode=${details.exitCode} name=${details.name || details.serviceName || '-'}`);
    if (details.type === 'GPU' && details.reason !== 'clean-exit') healthCheck('gpu-process-gone');
  });
}

/**
 * Create hidden window for audio capture
 * This window is never shown but keeps MediaRecorder/Web Audio API alive
 */
function createHiddenWindow() {
  if (quitting) return;
  const preloadPath = getPreloadPath();
  log('MVP-Echo Toolbar: Creating hidden capture window');

  hiddenWindow = new BrowserWindow({
    show: false,
    width: 1,
    height: 1,
    skipTaskbar: true,
    webPreferences: {
      backgroundThrottling: false,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      preload: preloadPath,
      additionalArguments: rendererFlags(),
    },
  });

  if (shouldUseDevServer()) {
    hiddenWindow.loadURL('http://localhost:5175/index.html');
  } else {
    const htmlPath = path.join(__dirname, '../../dist/renderer/index.html');
    hiddenWindow.loadFile(htmlPath);
  }

  lockNavigation(hiddenWindow);
  forwardConsole(hiddenWindow, "capture");

  // Every listener checks it is still about the CURRENT window: a late event
  // from a replaced one must not drop or rebuild its successor.
  const win = hiddenWindow;
  win.on('closed', () => {
    if (hiddenWindow === win) hiddenWindow = null;
  });

  let loadFailed = false;
  win.webContents.on('did-finish-load', () => {
    // Chromium's error page also "finishes loading".
    if (hiddenWindow !== win || loadFailed) return;
    captureState = 'up';
    if (engineInitialized) trayManager.showBaseline();
    else onLateCaptureUp?.();
  });
  win.webContents.on('did-fail-load', (_event, errorCode, errorDescription, _url, isMainFrame) => {
    if (hiddenWindow !== win || isMainFrame === false || errorCode === -3) return;
    loadFailed = true;
    captureState = 'dead';
    trayManager.setState('error', TrayManager.DETAILS.captureLost);
    log(`CRITICAL: capture window failed to load: ${errorCode} ${errorDescription}`);
  });

  // Without a rebuild, recording stays silently dead until a restart.
  win.webContents.on('render-process-gone', (_event, details) => {
    if (hiddenWindow !== win || quitting) return;
    log(`CRITICAL: Hidden window renderer gone! reason=${details.reason}, exitCode=${details.exitCode}`);
    recoverCaptureWindow(`renderer ${details.reason}`, { recreate: details.reason !== 'clean-exit' });
  });

  watchResponsiveness(win, 'capture', () => {
    if (hiddenWindow !== win || quitting || !isAlive(win)) return;
    if (!rebuildBudget.hasRoom() || !CAPTURE_RECOVERY_ENABLED) {
      log('Capture window still unresponsive; rebuild not allowed, leaving it');
      return;
    }
    log(`Capture window unresponsive for ${UNRESPONSIVE_RECOVERY_MS / 1000}s - forcing its renderer to exit`);
    win.webContents.forcefullyCrashRenderer(); // arrives as render-process-gone
  });
}

/**
 * Create popup window for transcription display + settings
 * Created lazily on first tray click, then hidden/shown
 */
function createPopupWindow() {
  if (quitting || (popupWindow && !popupWindow.isDestroyed())) {
    return;
  }

  const preloadPath = getPreloadPath();
  log('MVP-Echo Toolbar: Creating popup window');

  popupWindow = new BrowserWindow({
    show: false,
    width: 380,
    height: 300,
    frame: false,
    resizable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    transparent: false,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      preload: preloadPath,
      additionalArguments: rendererFlags(),
    },
  });

  if (shouldUseDevServer()) {
    popupWindow.loadURL('http://localhost:5175/popup.html');
  } else {
    const htmlPath = path.join(__dirname, '../../dist/renderer/popup.html');
    popupWindow.loadFile(htmlPath);
  }

  lockNavigation(popupWindow);
  forwardConsole(popupWindow, "popup");

  // Hide on blur (click outside) — but not during countdown
  popupWindow.on('blur', () => {
    if (countdownActive) return;
    if (popupWindow && !popupWindow.isDestroyed()) {
      popupWindow.hide();
    }
  });

  const win = popupWindow;
  win.on('closed', () => {
    if (popupWindow === win) popupWindow = null;
  });
  // A dead popup stayed on screen, blank and always-on-top. Discard it; the next
  // tray click builds a new one.
  win.webContents.on('render-process-gone', (_event, details) => {
    log(`Popup window renderer gone: reason=${details.reason}, exitCode=${details.exitCode}`);
    if (popupWindow === win) {
      popupWindow = null;
      countdownActive = false;
    }
    if (!win.isDestroyed()) win.destroy();
  });
  watchResponsiveness(win, 'popup');
}

/**
 * Position popup window above the tray icon
 */
function positionPopup() {
  if (!popupWindow || popupWindow.isDestroyed()) return;

  const trayBounds = trayManager.getBounds();
  if (!trayBounds) return;

  const display = screen.getDisplayNearestPoint({
    x: trayBounds.x,
    y: trayBounds.y,
  });

  const popupBounds = popupWindow.getBounds();
  const workArea = display.workArea;

  // Default: center horizontally above tray icon
  let x = Math.round(trayBounds.x + trayBounds.width / 2 - popupBounds.width / 2);
  let y;

  // Determine if taskbar is at top or bottom
  if (trayBounds.y < workArea.y + workArea.height / 2) {
    // Taskbar at top - show below tray
    y = trayBounds.y + trayBounds.height + 4;
  } else {
    // Taskbar at bottom - show above tray
    y = trayBounds.y - popupBounds.height - 4;
  }

  // Keep within screen bounds
  x = Math.max(workArea.x, Math.min(x, workArea.x + workArea.width - popupBounds.width));
  y = Math.max(workArea.y, Math.min(y, workArea.y + workArea.height - popupBounds.height));

  popupWindow.setPosition(x, y);
}

/**
 * Toggle popup visibility
 */
function togglePopup() {
  if (quitting) return;
  if (!popupWindow || popupWindow.isDestroyed()) {
    createPopupWindow();
    // Wait for window to be ready before showing
    popupWindow.once('ready-to-show', () => {
      positionPopup();
      popupWindow.show();
      popupWindow.focus();
    });
    return;
  }

  if (popupWindow.isVisible()) {
    popupWindow.hide();
  } else {
    // Send latest transcription data before showing
    popupWindow.webContents.send('transcription-updated', engineManager.getLastTranscription());
    positionPopup();
    popupWindow.show();
    popupWindow.focus();
  }
}

/**
 * Show the approved React welcome screen on first run.
 * Uses welcome-config.json to track "don't show again" preference.
 */
let welcomeWindow = null;

function showWelcomeWindow() {
  const preloadPath = getPreloadPath();

  welcomeWindow = new BrowserWindow({
    width: 540,
    height: 640,
    frame: false,
    resizable: false,
    alwaysOnTop: true,
    skipTaskbar: false,
    center: true,
    show: false,
    transparent: false,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      preload: preloadPath,
      additionalArguments: rendererFlags(),
    },
  });

  if (shouldUseDevServer()) {
    welcomeWindow.loadURL('http://localhost:5175/welcome.html');
  } else {
    const htmlPath = path.join(__dirname, '../../dist/renderer/welcome.html');
    welcomeWindow.loadFile(htmlPath);
  }

  lockNavigation(welcomeWindow);
  forwardConsole(welcomeWindow, "welcome");

  welcomeWindow.once('ready-to-show', () => {
    welcomeWindow.show();
    welcomeWindow.focus();
  });

  const win = welcomeWindow;
  win.on('closed', () => {
    if (welcomeWindow === win) welcomeWindow = null;
  });
  win.webContents.on('render-process-gone', (_event, details) => {
    log(`Welcome window renderer gone: reason=${details.reason}, exitCode=${details.exitCode}`);
    if (!win.isDestroyed()) win.destroy();
  });
  watchResponsiveness(win, 'welcome');
}

// ── App Lifecycle ──

app.whenReady().then(async () => {
  const MODELS_DIR = modelDir({ fallbackDir: app.getPath('userData') });
  modelServer = createModelServer({ dir: MODELS_DIR });
  log(`MVP-Echo Toolbar: model store = ${MODELS_DIR}`);

  // Fetch the GPU model for `variant` if it is not already on disk, and hand
  // back the fromUrls() map. net.fetch, not Node's fetch: Chromium's stack
  // honours system proxies, PAC scripts and corporate certificate stores, which
  // Node's ignores — using Node here would break every user behind a corporate
  // proxy who works today.
  ipcMain.handle('model:ensure', async (_e, variant, modelId) => {
    if (quitting) return { success: false, error: 'app is quitting', transient: true };
    try {
      // Started here rather than at app-ready so a user who never selects the
      // GPU engine never has a listening socket at all. start() is idempotent
      // and single-flight, so a switch, a retry and a restart share one port.
      const addr = await withDeadline(modelServer.start(), DEADLINES.MODEL_SERVER_START_MS, 'model server start');
      if (isComplete(variant, MODELS_DIR)) log(`ModelStore: ${variant} already on disk — no download`);
      const res = await ensureModel(variant, {
        dir: MODELS_DIR,
        urlFor: modelServer.urlFor,
        fetchImpl: net.fetch,
        // Straight into the record. This ran in the renderer's direction before,
        // on a channel with no listener and no preload entry — the second of the
        // two dead progress signals. EngineManager lives in this process, so
        // there is no IPC hop: the store's own cumulative total (computed from
        // the manifest before the first byte) becomes the percentage the user
        // sees, with no aggregation needed.
        onProgress: ({ pct, loaded, total }) => {
          engineManager.reportDownloadProgress({ modelId, loaded, total, pct });
        },
      });
      // The port, never the token: the log is pasted into issues, and a token in
      // it would be a working URL to the model directory for the session.
      log(`ModelStore: serving ${variant} on 127.0.0.1:${addr.port}`);
      return { success: true, urls: res.urls, filenames: res.filenames };
    } catch (err) {
      log('ModelStore: ensure failed:', err);
      return ensureFailure(err);
    }
  });

  // ── Prefetch the GPU model, visibly ──
  //
  // The CPU engine is bundled and works immediately, so the GPU model can be
  // fetched in the background before anyone selects it. That is what turns the
  // first-run wait into no wait at all.
  //
  // It is NOT silent. A silent 1.2GB pull is not delightful, it is just a
  // surprise you happen not to notice — so this reports progress into the same
  // record everything else reads, and the tray and popup show it while it runs.
  //
  // Deliberately narrow: only when the user has ALREADY chosen the GPU engine.
  // Fetching a gigabyte for someone who has only ever used the CPU engine is
  // their bandwidth spent on our guess. The moment they pick GPU, the download
  // is already done or already running.
  // Which encoder this machine runs is a fact only the renderer can probe.
  // Guessing fp16 here fetched 1.2GB for machines that cannot run it (XB-1).
  let rendererBackend = null;
  let prefetchStarted = false;

  ipcMain.handle('webgpu:backend', async (_e, report) => {
    rendererBackend = report || null;
    if (engineInitialized) prefetchSelectedModel();
    return { success: true };
  });

  // The renderer loaded `variant`. Only now, and only when it came from this
  // store, may the other variants' files be deleted.
  ipcMain.handle('webgpu:model-loaded', async (_e, loaded) => {
    if (loaded?.source !== 'disk' || !switchOn('modelPrune')) return { success: true };
    try {
      const removed = pruneAfterLoad(loaded.variant, MODELS_DIR);
      if (removed.length) log(`ModelStore: ${loaded.variant} loaded - removed superseded files: ${removed.join(', ')}`);
    } catch (err) {
      log('ModelStore: prune failed (not fatal):', err.message);
    }
    return { success: true };
  });

  function prefetchSelectedModel() {
    const state = engineManager.state;
    if (!state || state.engine !== 'webgpu' || quitting) return;
    if (process.argv.includes('--no-model-store')) return;
    if (rendererBackend?.backend !== 'webgpu-hybrid' || rendererBackend.encoderQuant !== 'fp16') return;
    if (prefetchStarted) return;
    prefetchStarted = true;
    const variant = 'fp16';
    if (isComplete(variant, MODELS_DIR)) return;   // nothing to do, stay quiet
    log('ModelStore: prefetching the GPU model in the background');
    // Fire and forget. ensureModel is single-flight, so a user selecting GPU
    // mid-prefetch joins this download rather than starting a second one.
    prefetchInFlight = true;
    withDeadline(modelServer.start(), DEADLINES.MODEL_SERVER_START_MS, 'model server start')
      .then(() => !quitting && ensureModel(variant, {
        dir: MODELS_DIR,
        urlFor: modelServer.urlFor,
        fetchImpl: net.fetch,
        onProgress: ({ pct, loaded, total }) => {
          engineManager.reportDownloadProgress({ modelId: state.modelId, loaded, total, pct });
        },
      }))
      .then(() => log('ModelStore: prefetch complete'))
      .catch((err) => {
        log('ModelStore: prefetch failed (not fatal):', err.message);
        // Without this the record kept saying 'downloading 47%' (EN-05).
        engineManager.noteDownloadFailed({ modelId: state.modelId, message: err.message });
      })
      .finally(() => { prefetchInFlight = false; });
  }

  // Load user config (keybind, etc.)
  const appConfig = loadAppConfig();
  let shortcutLabel = shortcutDisplayLabel(appConfig.shortcut);

  // Auto-approve the mic, and persistent-storage. The latter exempts the ~1.2GB
  // parakeet model blob (cached in IndexedDB) from Chromium quota eviction —
  // without it, navigator.storage.persist() is denied and the cache can be
  // evicted under storage pressure, forcing a full re-download on a later launch.
  // ── Cross-origin isolation ──
  // Without COOP/COEP, SharedArrayBuffer is undefined and parakeet.js falls
  // back to ONE WASM thread (backend.js:67-74). The decoder is FORCED onto WASM
  // in every webgpu mode, so that penalty is paid on every transcription, in
  // every packaged build, silently -- there is no error, just a permanently
  // worse RTF. vite.config.ts sets these for the dev server only, which is why
  // it never shows up while developing.
  //
  // 'credentialless' rather than 'require-corp': the model is fetched
  // cross-origin from HuggingFace, and require-corp would reject those
  // responses unless they carry CORP. credentialless permits them.
  // Escape hatch: this is the one change that could break a FRESH model
  // download (COEP vs. HuggingFace's CORS), and that cannot be verified on a
  // dev box with no Windows, no WebGPU and no real network. Launching with
  // --no-coi (or MVP_NO_COI=1) disables it WITHOUT a rebuild, so a single
  // build can test both states and isolate the cause of a failed download.
  if (COI_ENABLED) {
    session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
      // Only our OWN documents get the isolation headers. Stamping them onto a
      // cross-origin model download would be meaningless at best.
      const isOwnDocument =
        details.url.startsWith('file://') || details.url.startsWith('http://localhost:5175');
      if (!isOwnDocument) {
        callback({});
        return;
      }
      callback({
        responseHeaders: {
          ...details.responseHeaders,
          'Cross-Origin-Opener-Policy': ['same-origin'],
          'Cross-Origin-Embedder-Policy': ['credentialless'],
        },
      });
    });
    log(`MVP-Echo Toolbar: cross-origin isolation ON via --coi (multi-threaded WASM decode; on Chromium 150 this blocks the module worker)${SAB_SWITCH ? ' [+SharedArrayBuffer switch]' : ''}`);
  } else {
    log(`MVP-Echo Toolbar: cross-origin isolation OFF (default since 3.1.0; decode single-threaded unless the SAB switch works)${SAB_SWITCH ? ' [+SharedArrayBuffer switch]' : ''}`);
  }

  session.defaultSession.setPermissionRequestHandler((_webContents, permission, callback) => {
    if (permission === 'media' || permission === 'persistent-storage') {
      callback(true);
    } else {
      callback(false);
    }
  });

  // Create tray icon (pass shortcut label for dynamic tooltip)
  trayManager.create({
    onTogglePopup: togglePopup,
    onQuit: () => app.quit(),
    onRetryLast: () => {
      if (captureState === 'up' && isAlive(hiddenWindow)) hiddenWindow.webContents.send('capture:retry-last');
      else log('Retry last recording: capture window not available');
    },
    shortcutLabel,
  });
  watchSystemEvents();
  mark('t_tray', sinceStart());

  // Welcome window: show unless user dismissed this version's welcome
  const welcomeCfgPath = path.join(app.getPath('userData'), 'welcome-config.json');
  const currentVersion = app.getVersion();
  let showWelcome = true;
  // Shown by default when there is nothing readable.
  const welcomeData = readJsonWithBackup(welcomeCfgPath).value;
  // Show welcome again if version changed (new release)
  if (welcomeData) showWelcome = welcomeData.dismissedVersion !== currentVersion;

  if (showWelcome) {
    log('Showing welcome window');
    showWelcomeWindow();
  }

  // Register engine IPC handlers FIRST so the renderer's startup
  // cloud:get-config call doesn't race past unregistered handlers.
  // Window references are passed as getters and resolved lazily.
  engineManager.setupIPC({
    getHiddenWindow: () => hiddenWindow,
    getPopupWindow: () => popupWindow,
  });

  // Create hidden capture window (handlers exist; cloud:get-config will await
  // engineManager._readyPromise which resolves at the end of initialize())
  createHiddenWindow();

  // Show "starting" until the engine is genuinely ready. The tray used to read
  // "Ready" during this whole window while the hotkey did nothing.
  trayManager.setState('starting');

  // Register the global shortcut BEFORE awaiting the renderer load and engine
  // init. Those can take seconds (GPU probe) or, on a failed load, never
  // complete at all -- and the hotkey is the app's primary interaction, so its
  // registration must not be hostage to them. Presses that arrive early are
  // handled by the engineInitialized and captureState gates inside the handler.
  const onHotkey = () => {
    if (quitting) return;
    if (shortcutActive) {
      log('Global shortcut ignored (debounce active)');
      return;
    }

    // Explicit readiness flag, not inferred state. Before the engine resolves,
    // the renderer's selectedModel is still '' -- so it would NOT take its
    // "model not ready" branch and would instead start a recording routed to
    // the wrong (default) adapter, which then fails silently.
    if (!engineInitialized) {
      if (startupFailed) {
        // Startup is not "in progress" — it is over and it failed, with no
        // retry. Showing "Starting up..." here would erase the error state
        // (the only signal the user gets) and imply recovery that isn't
        // happening. Re-assert the error instead.
        log(`Global ${shortcutLabel} received but startup failed - staying in error state`);
        trayManager.setState('error', TrayManager.DETAILS.startupFailed);
        return;
      }
      log(`Global ${shortcutLabel} received before engine ready - ignoring`);
      trayManager.setState('starting');
      return;
    }

    // A send into a missing or still-loading window vanishes without a trace.
    if (captureState !== 'up' || !isAlive(hiddenWindow)) {
      log(`Global ${shortcutLabel} dropped - capture window is ${isAlive(hiddenWindow) ? captureState : 'gone'}`);
      const gone = captureState === 'dead' || !isAlive(hiddenWindow);
      // A press is the user asking again, so it may start a rebuild if the
      // budget has refilled.
      if (gone && CAPTURE_RECOVERY_ENABLED && rebuildBudget.hasRoom()) {
        recoverCaptureWindow('hotkey press');
      } else {
        if (gone) trayManager.setState('error', TrayManager.DETAILS.captureLost);
        else trayManager.setState('starting');
      }
      return;
    }

    shortcutActive = true;
    log(`Global ${shortcutLabel} detected - sending to hidden window`);

    // Send to hidden window WITHOUT bringing anything to foreground
    sendToggle(hiddenWindow);

    setTimeout(() => {
      shortcutActive = false;
    }, 500);
  };

  const registration = registerShortcut(
    (accelerator, handler) => globalShortcut.register(accelerator, handler),
    appConfig.shortcut, DEFAULT_SHORTCUT, onHotkey,
  );
  hotkey = { accelerator: registration.accelerator, handler: onHotkey };
  if (registration.rejected) {
    log(`Configured shortcut "${appConfig.shortcut}" cannot be registered (${registration.rejected}); ` +
        `using ${registration.accelerator}`);
    shortcutLabel = shortcutDisplayLabel(registration.accelerator);
    trayManager.setShortcutLabel(shortcutLabel);
  }

  mark('t_hotkey', sinceStart(), { registered: registration.registered });
  trayManager.setHotkeyProblem(registration.registered ? null : shortcutDisplayLabel(registration.accelerator));

  if (!registration.registered) {
    log(`Global shortcut ${shortcutLabel} registration failed - another application may be using it. ` +
        'Rechecked on resume, unlock and a second launch.');
  } else {
    log(`Global shortcut ${shortcutLabel} registered successfully`);
  }

  // Wait for the renderer to load before probing GPU via executeJavaScript.
  // Bounded: a failed or hung load must surface, not wedge startup forever.
  const loadResult = await waitForFirstLoad(hiddenWindow);
  // If the first window crashed and its replacement is already up, carry on.
  if (!loadResult.ok && captureState !== 'up') {
    startupFailed = true;
    captureState = 'dead';
    log(`CRITICAL: hidden capture window failed to load (${loadResult.reason}). ` +
        'Recording is unavailable; engine init waits for a capture window.');
    try { trayManager.setState('error', TrayManager.DETAILS.startupFailed); } catch (_e) { /* ignore */ }
    // Unblock IPC handlers awaiting readiness so the popup/Settings can still
    // open and show an error rather than hanging on every invoke().
    engineManager.abortInitialization(loadResult.reason);
    // Not final: a replacement (or a very slow first window) may still come up.
    // Deliberately unbounded; nothing is held while it waits.
    await new Promise((resolve) => { onLateCaptureUp = resolve; });
    onLateCaptureUp = null;
    startupFailed = false;
    log('Capture window is up after all - continuing startup');
    trayManager.setState('starting');
  }

  // Initialize engine manager (probes adapters, selects best one).
  // Resolves the engine-ready promise so awaiting IPC handlers proceed.
  // Push the engine record to every window on every change. Previously the
  // popup had no state channel at all and fabricated the status it displayed;
  // the renderer kept its own copy of "which model is selected" that could sit
  // 42 seconds stale. One writer in main, broadcast to all readers.
  engineManager.setStateBroadcaster((state) => {
    for (const win of [hiddenWindow, popupWindow, welcomeWindow]) {
      if (win && !win.isDestroyed()) {
        try { win.webContents.send('engine:state', state); } catch (_e) { /* window going away */ }
      }
    }
  });

  const engineStatus = await engineManager.initializeAndSignalReady();
  log('EngineManager initialized: ' + JSON.stringify(engineStatus));

  engineInitialized = true;
  // The window may have been lost while the engine was initializing.
  if (captureState === 'up') trayManager.showBaseline();
  log('MVP-Echo Toolbar: Engine ready');

  // Only once the record has been restored, so we know whether GPU is even the
  // user's engine. Returns immediately when the files are already on disk.
  prefetchSelectedModel();

  if (REPLAY_PATH) triggerReplay(REPLAY_PATH);
}).catch((error) => {
  // The unhandledRejection logger swallows this, which left a process holding the
  // single-instance lock with startup half done (MP-07).
  log('CRITICAL: startup failed:', error);
  startupFailed = true;
  try {
    // Without a tray there is no way to quit what is left.
    if (!trayManager.tray) trayManager.create({ onQuit: () => app.quit() });
    trayManager.setState('error', TrayManager.DETAILS.startupFailed);
  } catch (e) {
    log('Could not show the startup failure in the tray:', e);
  }
  engineManager.abortInitialization(error.message);
});

// Tray app: window-all-closed does NOT quit
app.on('window-all-closed', () => {
  // No-op - tray app stays alive
});

app.on('will-quit', () => {
  globalShortcut.unregisterAll();
  // Logging is async now, so anything queued during shutdown would be lost.
  flushSync();
});

app.on('before-quit', () => {
  if (quitting) return;
  quitting = true;
  log('MVP-Echo Toolbar: Shutting down');

  if (QUIT_WATCHDOG_ENABLED) {
    const watchdog = setTimeout(() => {
      log(`Quit did not finish within ${QUIT_WATCHDOG_MS}ms - forcing exit`);
      // app.exit skips will-quit, so its work is done here first.
      try { globalShortcut.unregisterAll(); } catch (_e) { /* exiting anyway */ }
      flushSync();
      app.exit(0);
    }, QUIT_WATCHDOG_MS);
    watchdog?.unref?.();
  }

  // Quit is one of the things a user can do DURING a 1.2GB load or a
  // transcription. Stop both, so no .part and no child process outlives us.
  if (switchOn('quitAbortDownloads')) abortAllDownloads('app is quitting');
  const killed = switchOn('quitKillChildren') ? killAllChildren() : 0;
  if (killed) log(`Shutdown: ended ${killed} child process(es)`);
  trayManager.destroy();
  // Close the listener so the port goes with the process rather than being held
  // by a half-open renderer socket.
  modelServer?.close().catch(() => {});
});

// ── IPC Handlers ──

// Recording state tracking (for logging)
ipcMain.handle('start-recording', async (_event, source = 'unknown') => {
  log(`Recording started via: ${source}`);
  return { success: true };
});

ipcMain.handle('stop-recording', async (_event, source = 'unknown') => {
  log(`Recording stopped via: ${source}`);
  return { success: true };
});

// Copy to clipboard — VERIFIED. The completion bell must mean "text is on the
// clipboard", not just "writeText was called". Windows clipboard writes can fail
// under contention (another app holding it), so write, read back, and retry once;
// return real success so the renderer only rings the bell on a confirmed copy.
ipcMain.handle('copy-to-clipboard', async (_event, text) => {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      clipboard.writeText(text);
      if (clipboard.readText() === text) {
        return { success: true };
      }
    } catch (e) {
      log('Clipboard write error: ' + (e && e.message ? e.message : e));
    }
    await new Promise((r) => setTimeout(r, 60)); // brief backoff before retry
  }
  log('Clipboard write could NOT be verified after retries');
  return { success: false };
});

// Diagnostics: renderer asks whether deep capture is enabled (set by launch flag).
ipcMain.handle('diag:enabled', async () => DIAG_ENABLED);

// Diagnostics: renderer streams one structured fingerprint line per recording.
// Written to the dedicated diagnostics file only when enabled.
ipcMain.handle('diag:record', async (_event, line) => {
  if (!DIAG_ENABLED) return { success: false };
  try {
    fs.appendFileSync(diagPath, `[${new Date().toISOString()}] ${line}\n`);
    return { success: true };
  } catch (e) {
    return { success: false, error: e && e.message };
  }
});

// Diagnostics: persist the exact captured PCM (as WAV) so it can be played back —
// the ground-truth test for captured-fine vs sparse vs corrupted. Files land in a
// subfolder next to the diagnostics log; only written when diagnostics are on.
const diagAudioDir = path.join(os.tmpdir(), 'mvp-echo-audio');
// One WAV per recording with no cap was the only genuinely unbounded growth in
// the app: it survives restarts and the startup sweep never matched it (that
// looks for 'mvp-echo-audio-*.webm' loose in the temp ROOT, not .wav files in
// this subdirectory). Keep a rolling window of the most recent recordings —
// those are the ones being diagnosed.
const MAX_DIAG_AUDIO_FILES = 40;

function pruneDiagAudio() {
  try {
    const files = fs.readdirSync(diagAudioDir)
      .filter(f => f.endsWith('.wav'))
      .map(f => {
        const full = path.join(diagAudioDir, f);
        return { full, mtime: fs.statSync(full).mtimeMs };
      })
      .sort((a, b) => b.mtime - a.mtime); // newest first
    for (const stale of files.slice(MAX_DIAG_AUDIO_FILES)) {
      try { fs.unlinkSync(stale.full); } catch (_e) { /* ignore */ }
    }
  } catch (_e) { /* ignore */ }
}

ipcMain.handle('diag:save-audio', async (_event, name, buf) => {
  if (!DIAG_ENABLED) return { success: false };
  try {
    if (!fs.existsSync(diagAudioDir)) fs.mkdirSync(diagAudioDir, { recursive: true });
    const safe = String(name).replace(/[^a-zA-Z0-9._-]/g, '_');
    const bytes = Buffer.from(buf instanceof ArrayBuffer ? new Uint8Array(buf) : buf);
    // Async: these are multi-MB WAVs and a sync write blocks the whole main
    // process — tray, popup and every other IPC handler — for its duration.
    await fs.promises.writeFile(path.join(diagAudioDir, safe), bytes);
    pruneDiagAudio();
    return { success: true };
  } catch (e) {
    return { success: false, error: e && e.message };
  }
});

// The capture window received a hotkey press.
ipcMain.handle('capture:toggle-received', async (_event, id) => {
  confirmPress(id);
  return { success: true };
});

// The capture window holds a failed recording, or no longer does.
ipcMain.handle('capture:retry-available', async (_event, available) => {
  try {
    if (!quitting) trayManager.setRetryAvailable(!!available);
    return { success: true };
  } catch (e) {
    return { success: false, error: e && e.message };
  }
});

// Tray state update. The tray is a pure reflection of renderer state — the
// renderer (CaptureApp) is the single authority for the recording/processing
// lifecycle and owns its own safety deadlines (60s processing valve + 590s
// auto-stop). The previous main-side 30s/600s timers were a second,
// unsynchronized source of truth: the 30s one fired mid-transcription and
// flipped the tray to "ready" while the renderer was still processing, so the
// next shortcut press was silently ignored ("alive but dead"). Removed.
ipcMain.handle('tray:update-state', async (_event, state, detail, isBaseline) => {
  if (isBaseline) trayManager.setBaseline(state, detail);
  else trayManager.setState(state, detail);
  return { success: true };
});

// For the popup banner: is the hotkey actually ours right now? (UX-05)
ipcMain.handle('hotkey:get-status', async () => ({
  label: hotkey ? shortcutDisplayLabel(hotkey.accelerator) : '',
  // Nothing to report before startup has tried.
  registered: !hotkey || globalShortcut.isRegistered(hotkey.accelerator),
}));

// Hide popup
ipcMain.handle('popup:hide', async () => {
  if (popupWindow && !popupWindow.isDestroyed()) {
    popupWindow.hide();
  }
  return { success: true };
});

// Countdown: hidden window sends timing data, main forwards to popup
ipcMain.handle('countdown:update', async (_event, data) => {
  if (quitting || !data) return { success: false, error: quitting ? 'app is quitting' : 'no countdown data' };
  countdownActive = !!data.active;

  // Ensure popup exists
  if (!popupWindow || popupWindow.isDestroyed()) {
    createPopupWindow();
    const ready = await waitForWindowReady(popupWindow, DEADLINES.POPUP_READY_MS);
    if (!ready.ok) {
      countdownActive = false;
      log(`Countdown popup unavailable (${ready.reason})`);
      return { success: false, error: ready.reason };
    }
  }

  // Force-show popup during countdown
  if (data.active && popupWindow && !popupWindow.isDestroyed()) {
    if (!popupWindow.isVisible()) {
      positionPopup();
      popupWindow.show();
      popupWindow.focus();
    }
  }

  // Forward countdown data to popup renderer
  if (popupWindow && !popupWindow.isDestroyed()) {
    popupWindow.webContents.send('countdown-update', data);
  }

  return { success: true };
});

// Debug: open DevTools for capture window (where audio/transcription logs are)
ipcMain.handle('debug:open-devtools', async () => {
  log('Opening DevTools for capture window');
  if (hiddenWindow && !hiddenWindow.isDestroyed()) {
    hiddenWindow.webContents.openDevTools({ mode: 'detach' });
  }
  return { success: true };
});

// Debug: receive log messages from capture window renderer
ipcMain.handle('debug:renderer-log', async (_event, message) => {
  log(`[capture] ${message}`);
});

// Welcome screen preference handlers
const welcomeConfigPath = path.join(app.getPath('userData'), 'welcome-config.json');

ipcMain.handle('welcome:set-preference', async (_event, preference) => {
  try {
    const data = { dismissedVersion: preference.dismissedVersion || app.getVersion() };
    writeJsonAtomic(welcomeConfigPath, data);
    log('Welcome preference saved: ' + JSON.stringify(data));
    return { success: true };
  } catch (err) {
    log('Failed to save welcome config: ' + err.message);
    return { success: false, error: err.message };
  }
});

ipcMain.handle('app:get-version', async () => {
  return app.getVersion();
});

// App config get/set — generic key-value access to app-config.json.
// Reuses the same file as the shortcut config, with safe merge-on-write.
ipcMain.handle('app-config:get', async () => {
  return loadAppConfig();
});

ipcMain.handle('app-config:set', async (_event, updates) => {
  const configPath = path.join(app.getPath('userData'), 'app-config.json');
  try {
    if (!updates || typeof updates !== 'object' || Array.isArray(updates)) {
      return { success: false, error: 'updates must be an object' };
    }
    const invalid = invalidConfigKeys(updates);
    if (invalid.length) {
      log(`app-config:set refused an invalid value for ${invalid.join(', ')}`);
      return { success: false, error: `invalid value for ${invalid.join(', ')}` };
    }
    const { config: current, source } = readAppConfig();
    // `current` is a stand-in here; saving it would replace the real settings.
    if (source === 'unreadable') {
      return { success: false, error: 'The settings file cannot be read right now; try again' };
    }
    const next = { ...current, ...updates };
    writeJsonAtomic(configPath, next);
    log('App config updated: ' + JSON.stringify(next));
    // The cues play in the capture window, which does not ask again by itself.
    if (('soundVolume' in updates || 'soundMuted' in updates) && isAlive(hiddenWindow)) {
      hiddenWindow.webContents.send('sound:settings', { soundVolume: next.soundVolume, soundMuted: next.soundMuted });
    }
    return { success: true };
  } catch (e) {
    log('Failed to write app-config.json: ' + (e && e.message ? e.message : e));
    return { success: false, error: e && e.message };
  }
});

ipcMain.handle('welcome:close', async () => {
  if (welcomeWindow && !welcomeWindow.isDestroyed()) {
    welcomeWindow.close();
  }
  return { success: true };
});
