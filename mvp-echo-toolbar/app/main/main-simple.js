const { app, BrowserWindow, ipcMain, globalShortcut, screen, session, clipboard, net, nativeTheme } = require('electron');
const path = require('path');
const os = require('os');
const fs = require('fs');

const { EngineManager } = require('../stt/engine-manager');
const TrayManager = require('./tray-manager');
const { createNotices } = require('./notices');
const {
  log, clearLog, getLogPath, flushSync, setFileLogging, isFileLogging, setConsoleSink, consoleLines, saveLog,
} = require('./logger');
const { popupNotice } = require('./notice-advice');
const { modelDir } = require('./model-store');
const { createModelIpc } = require('./model-ipc');
const { createModelSelection } = require('./model-selection');
const { createLiveIpc, CHANNELS: LIVE } = require('./live-ipc');
const { createPlatform } = require('./inject/platform');
const { createInjector } = require('./inject/injector');
const { createLiveTyper } = require('./live-type/live-typer');
const { acceleratorVk, createHotkeyGate } = require('./live-type/hotkey');
const { createLiveControl } = require('./live-type/live-control');
const { createLiveFinish } = require('./live-finish');
const { createLivePanel } = require('./live-panel-window');
const { isShell } = require('./app-names');
const { createTaskbar } = require('./inject/taskbar-win32');
const { createModelServer } = require('./model-server');
const { DEADLINES } = require('../stt/deadlines');
const { waitForWindowReady } = require('./window-ready');
const { mark, sinceStart } = require('./timing');
const { abortAllDownloads } = require('./model-downloader');
const { killAllChildren } = require('./child-registry');
const { switchOn, switchesOff, RENDERER_ARG } = require('./switches');
const { fitPopup, popupWorkAreaHeight } = require('./popup-size');
const { displayPaths } = require('./app-paths');
const { writeJsonAtomic, readJsonWithBackup } = require('../stt/atomic-json');
const { createConfigReader } = require('../stt/config-store');
const {
  UNRESPONSIVE_RECOVERY_MS, QUIT_WATCHDOG_MS,
  createRebuildBudget, invalidConfigKeys, sanitizeAppConfig, registerShortcut, shortcutDisplayLabel,
  liveShortcutPlan,
} = require('./lifecycle');

const logPath = getLogPath();
/** The loopback model server. Created at app-ready, bound lazily on first use. */
let modelServer = null;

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

// GPU gate (wave 4): ask Chromium for the discrete GPU before ready. ON unless --no-force-high-performance-gpu.
const gpuProbe = require('./gpu-probe');
const GPU_SWITCHES = gpuProbe.applyGpuSwitches(app, { log: (m) => console.log(m) });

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
/** Z records; X is the live version that types into the focused app (3.2.4). Was Ctrl+Alt+Shift+Z before 3.2.4. */
const DEFAULT_LIVE_SHORTCUT = 'CommandOrControl+Alt+X';

/** Reads app-config.json again only when the file has changed. Built on first use. */
let configReader = null;

/** @returns {{config: object, source: string}} `source` as in readJsonWithBackup. */
function readAppConfig() {
  const configPath = path.join(app.getPath('userData'), 'app-config.json');
  const defaults = {
    shortcut: DEFAULT_SHORTCUT, liveShortcut: DEFAULT_LIVE_SHORTCUT, micReadinessMode: 'keep-ready', micIdleReleaseMs: 30000,
  };

  // A damaged file is copied aside first: the next save replaces it.
  configReader ??= createConfigReader(configPath, 'app-config.json');
  const { value, source, fresh } = configReader();
  if (value) {
    // Merge with defaults so new keys are always present
    const { config, invalid } = sanitizeAppConfig(value, defaults);
    // Said once per change of the file, not once per key press.
    if (fresh && invalid.length) log(`app-config.json: invalid value for ${invalid.join(', ')}; using the default`);
    if (fresh) log('Loaded app config: ' + JSON.stringify(config));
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

// ── Packaged-exe smoke (CI): `--smoke-test --smoke-out=<file>` ──
// Starts the real exe headless, reads the shipped registry, writes one JSON line and exits.
// No window, no tray, no model download, no audio. Used by the Windows CI packaged-exe check.
if (process.argv.includes('--smoke-test')) {
  app.whenReady().then(async () => {
    const out = (process.argv.find((a) => a.startsWith('--smoke-out=')) || '').slice('--smoke-out='.length);
    let result;
    try {
      result = await require('./smoke-test').run({ app, argv: process.argv, resourcesPath: process.resourcesPath });
      result.rows = require('../stt/model-registry').list().length;
    } catch (e) {
      result = { ok: false, error: String((e && e.message) || e).slice(0, 200) };
    }
    try { if (out) require('fs').writeFileSync(out, JSON.stringify(result) + '\n'); } catch { /* the exit code still tells */ }
    app.exit(result.ok ? 0 : 1);
  });
  return;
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
// Windows toasts are filed under this id (the build's appId). The method exists on Windows only.
if (typeof app.setAppUserModelId === 'function') app.setAppUserModelId('com.mvpecho.toolbar');

// ── Startup Cleanup (Boy Scout: leave no trace) ──

// Fresh log file each session, only with `logging: true` in app-config.json (restart to apply).
clearLog();
setFileLogging(loadAppConfig().logging === true);

// Sweep orphaned audio temp files from previous sessions
try {
  const tmpDir = os.tmpdir();
  const orphans = fs.readdirSync(tmpDir).filter(f => f.startsWith('mvp-echo-audio-') && /\.(webm|wav)$/.test(f));
  if (orphans.length > 0) {
    orphans.forEach(f => {
      try { fs.unlinkSync(path.join(tmpDir, f)); } catch (_e) { /* ignore */ }
    });
  }
} catch (_e) { /* ignore */ }

log.event(`MVP-Echo Toolbar: Starting, log file: ${isFileLogging() ? logPath : 'off'}`);
// Print where config actually lands. engine-state.json was reported missing
// from %APPDATA%\mvp-echo-toolbar while the legacy configs were being READ from
// there successfully — a contradiction that no amount of reasoning at a
// distance resolved, so the app now states the path it resolves.
log.event(`MVP-Echo Toolbar: userData = ${app.getPath('userData')}`);

// Diagnostics: announce status + start a fresh diagnostics file when enabled.
if (DIAG_ENABLED) {
  try { fs.writeFileSync(diagPath, `# MVP-Echo diagnostics — session start ${new Date().toISOString()}\n`); } catch (_e) { /* ignore */ }
  log.event(`MVP-Echo Toolbar: DIAGNOSTICS ON → ${diagPath}`);
} else {
  log.event('MVP-Echo Toolbar: diagnostics OFF (launch with --diag or MVP_DEBUG=1 to enable)');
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
  healthCheck('second launch');
  togglePopup();
});

let hiddenWindow = null;
let popupWindow = null;
let shortcutActive = false;
let countdownActive = false;
/** The countdown opened the popup, without focus: it cannot hide on blur, so the end of the countdown takes it away. */
let countdownOpenedPopup = false;
function countdownOver() {
  if (countdownOpenedPopup && isAlive(popupWindow) && !popupWindow.isFocused()) popupWindow.hide();
  countdownOpenedPopup = false;
}
/** True while a live session is on: its audio is in the capture window. */
let liveActive = false;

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
/** { accelerator, handler, skip } for the live key; `skip` is why it was not registered, or null. */
let liveHotkey = null;
/** Set once the app is ready: the live IPC (live-ipc.js). */
let liveIpc = null;
/** Types committed live words into the focused app (Ctrl+Alt+X). Built in createLiveTyping(). */
let liveTyper = null;
/** Owns "is live on, and how does it end": one press always stops (live-type/live-control.js). */
let liveControl = null;
/** The panel by the clock (live-panel-window.js), and what happens to words that reached no window (live-finish.js). */
let livePanel = null;
let liveFinish = null;
/** Longest a clipboard write waits for the live typer's last words (above its 2 s modifier wait). */
const LIVE_SETTLE_WAIT_MS = 3000;
/** The live-typing injector (also used to read the foreground window at hotkey time) and the hotkey auto-repeat gate. */
let liveInjector = null;
let liveGate = null;

// ── Automatic behaviour. Off switches: ./switches.js ──
const offAtStartup = switchesOff();
log.event(`Automatic behaviour switches: ${offAtStartup.length ? `OFF: ${offAtStartup.join(', ')}` : 'all on'}`);
// Rebuilding a lost capture window, at most 3 times per 10 minutes.
const CAPTURE_RECOVERY_ENABLED = switchOn('captureRecovery');
// Forcing the process out when a quit stalls.
const QUIT_WATCHDOG_ENABLED = switchOn('quitWatchdog');
// The 'failed' state after a model load or download fails. Off: such a failure
// reads as 'loading', as it did before.
engineManager.failedStateEnabled = switchOn('failedState');
const rebuildBudget = createRebuildBudget();

const isAlive = (win) => !!win && !win.isDestroyed();

/** The toolbar's own windows, by process: also its renderers' and a second copy's. */
const isOwnWindow = (fg) => !!fg && ((fg.pid && fg.pid === process.pid) ||
  (typeof fg.processName === 'string' && fg.processName.toLowerCase() === path.basename(process.execPath).toLowerCase()));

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
  if (GPU_SWITCHES.softwareAllowed) flags.push('--mvp-allow-software-gpu');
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
    // The capture window's own console is the Debug console: not sent back to it.
    (label === 'capture' ? log.fromRenderer : log)(`[console:${label}:${level}] ${message}${where}`);
  });
}

/**
 * Observe a hung renderer. Logged always; `onStillHung` runs only if it never
 * responds in the meantime. Returning 'wait' asks to be called again later.
 */
function watchResponsiveness(win, label, onStillHung) {
  let timer = null;
  const disarm = () => { clearTimeout(timer); timer = null; };
  win.webContents.on('unresponsive', () => {
    log(`${label} window unresponsive`);
    if (!onStillHung || !CAPTURE_RECOVERY_ENABLED || timer) return;
    const check = () => {
      timer = null;
      if (onStillHung() === 'wait') timer = setTimeout(check, UNRESPONSIVE_RECOVERY_MS);
    };
    timer = setTimeout(check, UNRESPONSIVE_RECOVERY_MS);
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
function sendToggle(win, kind = 'dictate') {
  const channel = kind === 'live' ? LIVE.TOGGLE : 'global-shortcut-toggle';
  const id = ++pressSeq;
  if (!switchOn('pressWarning')) {
    win.webContents.send(channel, id);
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
  win.webContents.send(channel, id);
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
  // Only that renderer could end a countdown.
  countdownActive = false;
  liveActive = false;
  if (liveIpc) liveIpc.reset();
  livePanel?.lost();
  if (liveControl) { liveControl.rendererLost(); liveControl.stop('capture-lost').catch(() => {}); }
  else if (liveTyper) liveTyper.abort('error').catch(() => {});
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

/** Tray state first, then a toast, then a tray balloon (notices.js). Only after app ready. */
const notices = createNotices({
  getNotification: () => require('electron').Notification,
  showState: (text) => trayManager.setNotice(text),
  balloon: (b) => trayManager.balloon(b),
  log,
});
const notifyUser = (title, body) => notices.notify(title, body);

/** Is there audio in the capture window that goes with it: recording, transcribing or kept for retry? */
function captureHoldsAudio() {
  // The press warning covers the state it was raised over.
  const state = trayManager.detail === TrayManager.DETAILS.pressUnconfirmed ? coveredByPressWarning?.state : trayManager.state;
  return liveActive || countdownActive || trayManager.retryAvailable || state === 'recording' || state === 'processing';
}

/** The one pending retry after the rebuild budget ran out. */
let captureRetryTimer = null;
function scheduleCaptureRetry() {
  clearTimeout(captureRetryTimer);
  captureRetryTimer = setTimeout(() => {
    captureRetryTimer = null;
    if (!quitting && captureState === 'dead') recoverCaptureWindow('retrying after the rebuild limit');
  }, rebuildBudget.retryInMs() + 1000);
  if (captureRetryTimer && captureRetryTimer.unref) captureRetryTimer.unref();
}

/**
 * Replace a lost capture window, within the budget. When it will not, the tray
 * says so: it used to say "Ready" with nothing left to record with (MP-04).
 *
 * @returns {boolean} whether a new window is on its way
 */
function recoverCaptureWindow(why, { recreate = true } = {}) {
  if (quitting) return false;
  if (captureHoldsAudio()) notifyUser('MVP-Echo', 'The recording was lost: the audio capture process stopped.');
  if (countdownActive && isAlive(popupWindow)) { popupWindow.webContents.send('countdown-update', { active: false }); countdownOver(); }
  forgetCaptureRenderer();
  discardCaptureWindow();

  const allowed = recreate && CAPTURE_RECOVERY_ENABLED && rebuildBudget.take();
  if (!allowed) {
    captureState = 'dead';
    // Out of budget is temporary: try again when the window of time has room.
    const retry = recreate && CAPTURE_RECOVERY_ENABLED;
    const detail = retry ? TrayManager.DETAILS.captureRetry : TrayManager.DETAILS.captureLost;
    if (retry) scheduleCaptureRetry();
    trayManager.setState('error', detail);
    const cause = !recreate ? 'it exited cleanly'
      : !CAPTURE_RECOVERY_ENABLED ? 'capture recovery is switched off'
        : 'too many rebuilds in the last 10 minutes';
    log(`Capture window lost (${why}) - not recreating it: ${cause}. Recording is unavailable; ` +
        `${retry ? 'trying again later' : 'restart the app if it does not come back'}.`);
    if (retry) notifyUser('MVP-Echo', detail);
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
  } else {
    let restored = false;
    try { restored = !!globalShortcut.register(accelerator, handler); } catch (e) { log('Hotkey re-registration threw:', e); }
    trayManager.setHotkeyProblem(restored ? null : shortcutDisplayLabel(accelerator));
    log(restored
      ? `Global shortcut ${shortcutDisplayLabel(accelerator)} registered (${why})`
      : `Global shortcut ${shortcutDisplayLabel(accelerator)} still unavailable (${why}) - another application may be using it`);
  }
  verifyLiveHotkey(why);
}

/** The live key, checked the same way. A problem shows in the tooltip only. */
function verifyLiveHotkey(why) {
  if (!liveHotkey || liveHotkey.skip || quitting) return;
  const { accelerator, handler } = liveHotkey;
  if (globalShortcut.isRegistered(accelerator)) {
    trayManager.setLiveHotkeyProblem(null);
    return;
  }
  let restored = false;
  try { restored = !!globalShortcut.register(accelerator, handler); } catch (e) { log('Live hotkey re-registration threw:', e); }
  trayManager.setLiveHotkeyProblem(restored ? null : shortcutDisplayLabel(accelerator));
  log(restored
    ? `Global live shortcut ${shortcutDisplayLabel(accelerator)} registered (${why})`
    : `Global live shortcut ${shortcutDisplayLabel(accelerator)} still unavailable (${why}) - another application may be using it`);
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
      livePanel?.displaysChanged();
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
  // Chromium's own view of whether the capture window is producing sound (the cue
  // chirp and ding). Evidence only: audible=true proves Chromium rendered audio, not
  // that the headset played it. Documented Electron event: webContents 'audio-state-changed'.
  hiddenWindow.webContents.on('audio-state-changed', (e) => {
    log(`[capture] audio-state-changed audible=${!!(e && e.audible)}`);
  });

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
    // What was said before this window could listen, then every later line.
    for (const line of consoleLines()) win.webContents.send('log:console', line);
    consoleWindow = win;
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
    if (!rebuildBudget.hasRoom()) {
      log('Capture window still unresponsive; rebuild not allowed now, leaving it');
      return 'wait';
    }
    if (captureHoldsAudio()) {
      log('Capture window still unresponsive, but it holds a recording: leaving it');
      return 'wait';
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
    // A tool window: one that Windows ties to a virtual desktop would pull the user to it when it takes the focus.
    type: 'toolbar',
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
/** Log the foreground window's class and process (names only, never text). Never throws. */
function logForeground(when) {
  try {
    const f = liveInjector && liveInjector.foreground();
    if (f) log(`Foreground ${when}: class=${f.className || '?'} process=${f.processName || '?'} elevated=${f.elevated} probablyElevated=${!!f.probablyElevated}`);
  } catch (e) { log(`Foreground ${when}: unreadable (${e && e.message})`); }
}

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

  // GPU gate (wave 4): a sentinel left by a GPU load that never finished marks that row failed, once, now.
  {
    const { createGpuRecordStore, registerGpuRecordIpc } = require('./gpu-record');
    let ortWeb = 'unknown';
    try { ortWeb = require('onnxruntime-web/package.json').version; } catch (_e) { /* packaged: not resolvable */ }
    const gpuStore = createGpuRecordStore(path.join(app.getPath('userData'), 'gpu-gate'),
      { app: app.getVersion(), electron: process.versions.electron, ort_web: ortWeb }, { log });
    gpuStore.sweepStale();
    registerGpuRecordIpc(ipcMain, gpuStore, { log });
  }

  // Every `model:*` channel, the install records and the launch check live in
  // model-ipc.js. Pushes go to every open window, like `engine:state`.
  const broadcastToWindows = (channel, payload) => {
    for (const win of [hiddenWindow, popupWindow, welcomeWindow]) {
      if (win && !win.isDestroyed()) {
        try { win.webContents.send(channel, payload); } catch (_e) { /* window going away */ }
      }
    }
  };
  const modelIpc = createModelIpc({
    root: MODELS_DIR,
    engine: engineManager,
    // net.fetch, not Node's fetch: Chromium's stack honours system proxies, PAC
    // scripts and corporate certificate stores, which Node's ignores -- using
    // Node here would break every user behind a corporate proxy who works today.
    fetchImpl: net.fetch,
    broadcast: broadcastToWindows,
    startServer: () => modelServer.start(),
    urlFor: (name) => modelServer.urlFor(name),
    isQuitting: () => quitting,
    log,
  });
  // Existing v2 files become install records in place: never moved, never fetched.
  modelIpc.adopt();
  modelIpc.watchLocalUse();
  modelIpc.register(ipcMain);

  // The one place a model becomes the active one: `model:select` downloads,
  // verifies and load-proves it, then commits; `engine.switchModel` is a wrapper.
  const modelSelection = createModelSelection({
    engine: engineManager,
    modelIpc,
    broadcast: broadcastToWindows,
    getHiddenWindow: () => hiddenWindow,
    log,
  });
  modelSelection.register(ipcMain);

  // Live typing: the injector (SendInput through koffi on Windows; other platforms throw a clear
  // 'not supported yet' on first use) and the typer that owns the inline marker.
  liveInjector = createInjector({
    platform: createPlatform({ log }),
    clipboard,
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    log,
  });
  // Electron registers hotkeys without MOD_NOREPEAT, so a held key repeats the callback: see live-type/hotkey.js.
  liveGate = createHotkeyGate({
    getVk: () => acceleratorVk(liveHotkey && liveHotkey.accelerator),
    keysDown: () => liveInjector.keysDown(),
    setTimer: (fn, ms) => setTimeout(fn, ms),
    clearTimer: (h) => clearTimeout(h),
    now: () => Date.now(),
    log,
  });
  liveTyper = createLiveTyper({
    injector: liveInjector,
    settings: () => {
      const c = loadAppConfig();
      return {
        enabled: c.liveTypingEnabled !== false,
        markerMode: c.liveMarkerMode || 'off',
        injectMode: c.liveInjectMode || 'auto',
        markerPolicyOverrides: c.liveMarkerPolicyOverrides || {},
        abortOnInput: c.liveAbortOnInput === true,
      };
    },
    // Our own windows (toolbar, popup) are never typed into: text is held until another window has the focus.
    isOwn: isOwnWindow,
    // With the panel there to show it, words go to one target window; without it they follow the focus.
    pinWindow: () => !!livePanel && livePanel.usable(),
    canTarget: (fg) => !isShell(fg),
    onFailed: (code) => { if (liveControl) liveControl.onTyperFailed(code); },
    onState: (s) => { try { trayManager.setLiveTyping(s === 'listening'); } catch (_e) { /* tray not built yet */ } },
    notify: (message) => {
      log(`Live typing notice: ${message}`);
      notifyUser('MVP-Echo live typing', message);
    },
    log,
  });

  // Settled words that reached no window go to the clipboard when the session ends.
  liveFinish = createLiveFinish({ typer: liveTyper, clipboard, onResult: (r) => livePanel.finished(r), log });

  // The panel by the clock: live is on, which app gets the words, Stop (live-panel-window.js).
  const panelFile = path.join(app.getPath('userData'), 'live-panel.json');
  livePanel = createLivePanel({
    BrowserWindow, screen,
    nativeTheme: nativeTheme || {},
    typer: liveTyper,
    // The same as pressing the key that started it.
    onStop: (session) => {
      if (session === 'record') { if (hotkey) hotkey.handler(); return; }
      liveControl.stop('panel').catch((e) => log(`Live stop failed: ${e && e.message}`));
    },
    onCopyAgain: () => liveFinish.retry(),
    enabled: () => loadAppConfig().livePreviewWindow !== false,
    preload: path.resolve(__dirname, '../preload/panel-preload.js'),
    outlineFile: path.join(__dirname, 'panel-outline.html'),
    loadPage: (win) => (shouldUseDevServer()
      ? win.loadURL('http://localhost:5175/panel.html')
      : win.loadFile(path.join(__dirname, '../../dist/renderer/panel.html'))),
    prepare: (win) => { lockNavigation(win); forwardConsole(win, 'live panel'); watchResponsiveness(win, 'live panel'); },
    waitReady: (win) => waitForWindowReady(win, DEADLINES.POPUP_READY_MS),
    store: { read: () => readJsonWithBackup(panelFile).value, write: (r) => writeJsonAtomic(panelFile, r) },
    icon: async (file) => { const i = await app.getFileIcon(file, { size: 'normal' }); return i.isEmpty() ? null : i.toDataURL(); },
    isOwn: isOwnWindow,
    stopKey: (session) => { const key = session === 'record' ? hotkey : liveHotkey; return key ? shortcutDisplayLabel(key.accelerator) : ''; },
    taskbar: createTaskbar({ log }),
    noFocus: switchOn('panelNoFocus'),
    isQuitting: () => quitting,
    log,
  });
  livePanel.register(ipcMain);
  // The text of a recording (Ctrl+Alt+Z), whichever engine made it.
  engineManager.onTranscription = (text) => livePanel.recorded(text);
  for (const event of ['display-added', 'display-removed', 'display-metrics-changed']) screen.on?.(event, () => livePanel.displaysChanged());

  liveControl = createLiveControl({
    typer: liveTyper,
    sendStop: () => { if (isAlive(hiddenWindow)) hiddenWindow.webContents.send(LIVE.STOP); },
    setLiveActive: (active) => { liveActive = !!active; if (!active) livePanel.stopRequested(); },
    gate: liveGate,
    setTyping: (on) => trayManager.setLiveTyping(on),
    log,
  });

  // Live transcribe: `live:transcribe-chunk`, `live:update`, `live:support` (live-ipc.js).
  liveIpc = createLiveIpc({
    engine: engineManager,
    setLiveActive: (active) => { liveActive = !!active; },
    onLiveUpdate: (v) => {
      liveControl.onRendererUpdate(v);
      if (v.active && v.seq === 0 && !v.committed) liveFinish.begin();
      const typed = liveTyper.onUpdate(v).catch((e) => log(`Live typing update failed: ${e && e.message}`));
      livePanel.update(v);
      if (!v.active) liveFinish.end(v, typed);
      else typed.then(() => livePanel.look());
    },
    isQuitting: () => quitting,
    foreground: () => (liveInjector ? liveInjector.foreground() : null),
    log,
  });
  liveIpc.register(ipcMain);

  // Fetch the GPU model for `variant` if it is not already on disk, and hand
  // back the fromUrls() map. With the files present this makes no network call.
  ipcMain.handle('model:ensure', async (_e, variant, modelId) => modelIpc.ensure(variant, modelId));

  // ── Prefetch the GPU model, visibly ──
  //
  // The CPU engine is bundled and works immediately, so the GPU model can be
  // fetched in the background before anyone selects it. That is what turns the
  // first-run wait into no wait at all. It is NOT silent: it reports progress into
  // the same record everything else reads, and the tray and popup show it.
  //
  // Deliberately narrow: only when the user has ALREADY chosen the GPU engine,
  // and it follows the selected model's row (model-ipc.js prefetch).
  // Which encoder this machine runs is a fact only the renderer can probe.
  // Guessing fp16 here fetched 1.2GB for machines that cannot run it (XB-1).
  let rendererBackend = null;
  const prefetchSelectedModel = () => modelIpc.prefetch(rendererBackend, {
    noModelStore: process.argv.includes('--no-model-store'),
  });

  ipcMain.handle('webgpu:backend', async (_e, report) => {
    rendererBackend = report || null;
    if (engineInitialized) prefetchSelectedModel();
    return { success: true };
  });

  // The renderer loaded `variant`. Now (and only now, and only when it came from
  // this store) may the same model's other variants be deleted.
  ipcMain.handle('webgpu:model-loaded', async (_e, loaded) => modelIpc.modelLoaded(loaded, {
    prune: switchOn('modelPrune'),
  }));

  // Load user config (keybind, etc.)
  const appConfig = loadAppConfig();
  let shortcutLabel = shortcutDisplayLabel(appConfig.shortcut);
  let liveShortcutLabel = shortcutDisplayLabel(appConfig.liveShortcut || DEFAULT_LIVE_SHORTCUT);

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
    onToggleLive: () => { if (liveHotkey) liveHotkey.handler(); },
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
  // One handler per key. They share every gate; each has its own debounce flag and
  // its own wording in the log. The dictate lines are exactly what they always were.
  const makeHotkeyHandler = (kind) => () => {
    const live = kind === 'live';
    const who = () => (live ? `Global live ${liveShortcutLabel}` : `Global ${shortcutLabel}`);
    if (quitting) return;
    // Live: snapshot the foreground FIRST, before any of our code (or windows) can change it, and keep it for
    // liveTyper.start(). The gate ignores held-key auto-repeat until the key was released (replaces the 500 ms debounce).
    let liveSnap = null;
    if (live) {
      try { liveSnap = liveInjector ? liveInjector.foreground() : null; } catch (e) { log(`Live hotkey: foreground unreadable (${e && e.message})`); }
      const gate = liveGate ? liveGate.accept() : { ok: true };
      if (!gate.ok) {
        log(`Global live shortcut ignored (${gate.reason === 'held' ? 'key still held, auto-repeat' : 'too soon after the last press'})`);
        return;
      }
      logForeground('at live hotkey');
      // One press ALWAYS stops when any live session exists, before any readiness check: stop must work even when
      // the capture window is busy or gone. No resume path (the maintainer's 3.2.6 run needed four presses).
      if (liveControl && liveControl.exists()) {
        log(`${who()} detected - stopping live`);
        liveControl.stop('hotkey').catch((e) => log(`Live stop failed: ${e && e.message}`));
        return;
      }
    } else if (shortcutActive) {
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
        log(`${who()} received but startup failed - staying in error state`);
        trayManager.setState('error', TrayManager.DETAILS.startupFailed);
        return;
      }
      log(`${who()} received before engine ready - ignoring`);
      trayManager.setState('starting');
      return;
    }

    // A send into a missing or still-loading window vanishes without a trace.
    if (captureState !== 'up' || !isAlive(hiddenWindow)) {
      log(`${who()} dropped - capture window is ${isAlive(hiddenWindow) ? captureState : 'gone'}`);
      const gone = captureState === 'dead' || !isAlive(hiddenWindow);
      // A press is the user asking again, so it may start a rebuild if the
      // budget has refilled.
      if (gone && CAPTURE_RECOVERY_ENABLED && rebuildBudget.hasRoom()) {
        recoverCaptureWindow(live ? 'live hotkey press' : 'hotkey press');
      } else {
        if (gone) trayManager.setState('error', TrayManager.DETAILS.captureLost);
        else trayManager.setState('starting');
      }
      return;
    }

    // Live typing starts together with the live session; if it cannot start it ends the session (live-control.js).
    if (live && liveTyper && liveControl) {
      liveControl.start(liveSnap, loadAppConfig().liveTypingEnabled !== false);
    }

    if (!live) shortcutActive = true;
    log(`${who()} detected - sending to hidden window`);

    // Send to hidden window WITHOUT bringing anything to foreground
    sendToggle(hiddenWindow, kind);

    if (!live) setTimeout(() => { shortcutActive = false; }, 500);
  };
  const onHotkey = makeHotkeyHandler('dictate');
  const onLiveHotkey = makeHotkeyHandler('live');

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
    log.event(`Global shortcut ${shortcutLabel} registered successfully`);
  }

  // The live key goes through the same registration and failure path. It never
  // changes the dictation key's status or the tray icon.
  const livePlan = liveShortcutPlan(appConfig, hotkey.accelerator, DEFAULT_LIVE_SHORTCUT);
  if (livePlan.skip) {
    liveHotkey = { accelerator: livePlan.wanted, handler: onLiveHotkey, skip: livePlan.skip };
    liveShortcutLabel = shortcutDisplayLabel(livePlan.wanted);
    log(`Live shortcut ${liveShortcutLabel} not registered (${livePlan.skip})`);
  } else {
    const liveRegistration = registerShortcut(
      (accelerator, handler) => globalShortcut.register(accelerator, handler),
      livePlan.wanted, livePlan.fallback, onLiveHotkey,
    );
    liveHotkey = { accelerator: liveRegistration.accelerator, handler: onLiveHotkey, skip: null };
    liveShortcutLabel = shortcutDisplayLabel(liveRegistration.accelerator);
    if (liveRegistration.rejected) {
      log(`Configured live shortcut "${appConfig.liveShortcut}" cannot be registered (${liveRegistration.rejected}); ` +
          `using ${liveRegistration.accelerator}`);
    }
    trayManager.setLiveHotkeyProblem(liveRegistration.registered ? null : liveShortcutLabel);
    (liveRegistration.registered ? log.event : log)(liveRegistration.registered
      ? `Global live shortcut ${liveShortcutLabel} registered successfully`
      : `Global live shortcut ${liveShortcutLabel} registration failed - another application may be using it. ` +
        'Rechecked on resume, unlock and a second launch.');
  }

  trayManager.setLiveShortcutLabel(liveShortcutLabel);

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
  let loggedState = null;
  engineManager.setStateBroadcaster((state) => {
    // One line when the state or the model changes (download percentages do not).
    const status = state.status === 'unknown' && state.engine !== 'webgpu' ? 'ready' : state.status;
    const line = `State: ${status} · ${state.modelId} · ${state.engine}`;
    if (line !== loggedState) { loggedState = line; log.event(line); }
    for (const win of [hiddenWindow, popupWindow, welcomeWindow]) {
      if (win && !win.isDestroyed()) {
        try { win.webContents.send('engine:state', state); } catch (_e) { /* window going away */ }
      }
    }
  });

  const engineStatus = await engineManager.initializeAndSignalReady();
  log.event('EngineManager initialized: ' + JSON.stringify(engineStatus));

  engineInitialized = true;
  // The window may have been lost while the engine was initializing.
  if (captureState === 'up') trayManager.showBaseline();
  log.event('MVP-Echo Toolbar: Engine ready');

  // The launch check marks the catalog for the selected model (damaged / missing)
  // from file sizes alone. It never changes the selection and never downloads.
  modelIpc.launchCheck();

  // A restored CPU or server choice is proved once in the background (a failure
  // marks the row and the record; nothing is switched for the user).
  setTimeout(() => {
    modelSelection.proveActive().catch((e) => log('ModelSelect: boot proof failed:', e && e.message));
  }, 5000).unref?.();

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
  // A pending live-typing clipboard restore would be lost with the process: put the user's text back now.
  try { if (liveInjector) liveInjector.restoreClipboardNow(); } catch (_e) { /* exiting anyway */ }
  try { if (liveFinish) liveFinish.flushOnQuit(); } catch (_e) { /* exiting anyway */ }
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
  // Release the resident CPU model (worker thread) so the process can exit cleanly.
  try { engineManager.disposePersistentHost().catch(() => {}); } catch (_e) { /* quitting */ }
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
  livePanel?.recordStarted();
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
  // Live's last words may still be going in (paste mode borrows the clipboard): write after them, bounded.
  if (liveTyper) {
    await Promise.race([liveTyper.settled().then(() => liveFinish.settled()), new Promise((r) => setTimeout(r, LIVE_SETTLE_WAIT_MS))]);
    if (isAlive(hiddenWindow) && _event && _event.sender === hiddenWindow.webContents) text = liveFinish.textFor(text);
  }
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
  // The line says the same thing as the icon, always.
  livePanel?.signal(state, typeof detail === 'string' ? detail : undefined, !!isBaseline);
  return { success: true };
});

// For the popup banner: is the hotkey actually ours right now? (UX-05)
ipcMain.handle('hotkey:get-status', async () => ({
  label: hotkey ? shortcutDisplayLabel(hotkey.accelerator) : '',
  // Nothing to report before startup has tried.
  registered: !hotkey || globalShortcut.isRegistered(hotkey.accelerator),
}));

// For the popup banner and Settings: is the live key ours right now?
// `hotkey:get-status` above is the dictation key and keeps its shape.
ipcMain.handle('hotkey:get-live-status', async () => {
  if (!liveHotkey) return { label: '', registered: true, reason: null };
  const label = shortcutDisplayLabel(liveHotkey.accelerator);
  if (liveHotkey.skip) return { label, registered: false, reason: liveHotkey.skip };
  const registered = globalShortcut.isRegistered(liveHotkey.accelerator);
  return { label, registered, reason: registered ? null : 'Not working: another app may be using it' };
});

// The popup is as tall as its content, capped to the screen's work area.
ipcMain.handle('popup:set-height', async (_event, height) => {
  if (!popupWindow || popupWindow.isDestroyed()) return { success: false, error: 'no popup window' };
  const tray = trayManager.getBounds();
  const display = tray ? screen.getDisplayNearestPoint({ x: tray.x, y: tray.y })
    : screen.getDisplayMatching(popupWindow.getBounds());
  const size = fitPopup(height, popupWorkAreaHeight(display));
  if (!size) return { success: false, error: 'height must be a positive number' };
  // setBounds works on a window that is not resizable (Electron moves its min/max with it).
  popupWindow.setBounds(size);
  positionPopup();
  return { success: true, ...size };
});

// The paths Help and Debug show.
ipcMain.handle('app:get-paths', async () => ({
  ...displayPaths({
    platform: process.platform,
    appData: app.getPath('appData'),
    tmp: require('os').tmpdir(),
    config: path.join(app.getPath('userData'), 'app-config.json'),
    log: getLogPath(),
  }),
  logging: isFileLogging(),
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
      countdownOpenedPopup = true;
      popupWindow.showInactive(); // it comes by itself: it must not take the focus from what the user is doing
    }
  }

  // Forward countdown data to popup renderer
  if (popupWindow && !popupWindow.isDestroyed()) {
    popupWindow.webContents.send('countdown-update', data);
  }
  if (!data.active) countdownOver();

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
  log.fromRenderer(`[capture] ${message}`);
});

// Debug: "Save log" writes the lines kept in memory to the Downloads folder.
ipcMain.handle('debug:save-log', async () => {
  try {
    return { success: true, path: saveLog(app.getPath('downloads')) };
  } catch (e) {
    log('Save log failed: ' + (e && e.message));
    return { success: false, error: (e && e.message) || 'could not write the file' };
  }
});

// The popup's error banner: what the tray says, plus what to do (notice-advice.js).
ipcMain.handle('notice:get', async () => popupNotice(trayManager.problem));
trayManager.onProblem((text) => {
  if (popupWindow && !popupWindow.isDestroyed()) popupWindow.webContents.send('notice:changed', popupNotice(text));
});

// Main's event and error lines, as they happen, to the Debug console.
let consoleWindow = null;
setConsoleSink((line) => {
  if (consoleWindow && !consoleWindow.isDestroyed()) consoleWindow.webContents.send('log:console', line);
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
    if (Object.hasOwn(updates, 'livePreviewWindow')) livePanel?.settingChanged();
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
