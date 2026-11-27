# S3 — Main-process reliability & startup review (read-only)

Scope: `app/main/main-simple.js` (1129 l), `tray-manager.js`, `model-server.js`, `model-downloader.js`,
`model-store.js`, `logger.js`, `app/preload/preload.js`; followed into `app/stt/**` only at main-process seams.
Binary reviewed: HEAD `3b3bf4e` (3.1.0, Electron 43.4.0 / Chromium 150 / Node 24). Probes ran on a Linux box
(i9-10980XE, Node 22.23, Electron 43.4.0 headless) — Windows numbers are **Assumed** unless said otherwise.

Confidence scale: **Verified** = reproduced by running something · **Tested** = an existing test covers it ·
**Assumed** = reasoned from reading. The five existing test files for these modules (106 tests) pass;
nothing in `test/` touches `main-simple.js` lifecycle (`render-process-gone`, `second-instance`, `startupFailed`
have zero hits in `test/`) — consistent with BRIDGE.md's "every defect was in the wiring".

## 0. Status of earlier audits and BRIDGE.md (not re-reported)

| Item | Status |
|---|---|
| raw/01 P1 hotkey registered after engine init | FIXED (`main-simple.js:784`, before `await`) |
| raw/01 P1 `whenReady` hangs on failed load | FIXED (`waitForFirstLoad`, 15 s) — but see S3-08 |
| raw/01 P2 sync log writes | FIXED (queue + one in-flight `appendFile`) |
| raw/01 P2 temp sweep before lock check | **STILL OPEN, and worse than reported** — S3-09 |
| raw/01 P2 `countdown:update` unbounded await | **STILL OPEN** (`:1037`) — S3-13 |
| raw/01 P3 welcome window created before hidden window | STILL OPEN — S3-18 |
| raw/01 P3 `app-config:set` shortcut has no live effect | STILL OPEN (latent) — S3-20 |
| raw/08 / F10 `capture:request-reload`, `popup:copy-and-close` dead | still dead (no renderer caller; `requestCaptureReload` unused) |
| BRIDGE #10 CDN fetch of onnxruntime | still present (no `wasmPaths`/`jsdelivr` anywhere in `app/`; not main-process code) |
| BRIDGE #12 failed load reads as "loading" | still present (`engine-state.js:201`, `applyModelReady(false)` → `'loading'`) |

Docs cited (Context7, `/electron/electron`, `/electron-userland/electron-builder`, current): see inline.

---

## 1. STARTUP — trace, and ranked wins

### 1.1 Critical path (process start → "hotkey works")

1. **Portable stub (NSIS)** extracts the whole app to `%TEMP%\<ksuid>` — before any JS of ours runs (S3-01).
2. Electron boot → `main-simple.js` module scope (sync): `require` engine-manager + 3 adapters
   (each `new …Adapter()` does sync `existsSync`/`readFileSync` of its config), `new TrayManager()`,
   `clearLog()` (`writeFileSync`), `readdirSync(os.tmpdir())` full sweep (`:108`), then `requestSingleInstanceLock` (`:172`)
   — i.e. the lock is checked *after* the side effects (S3-09).
3. `app.whenReady()` → `modelDir`, `createModelServer` (no socket yet — good), `loadAppConfig()` (sync),
   permission handler, `trayManager.create` (sync `Tray`), sync read of `welcome-config.json`,
   `showWelcomeWindow()` (**a whole BrowserWindow + renderer before the one that matters**), `setupIPC`,
   `createHiddenWindow()`, register hotkey (`:784`).
4. `await waitForFirstLoad(hiddenWindow)` — hidden renderer fully loads (bundle parse + React mount). Old log (June, Electron 28,
   `_remove/mvp-echo-toolbar-debug.log:3-5`): window create 12:19:06.479 → "Initializing" 12:19:08.427 ⇒ **~1.95 s**.
5. `engineManager.initializeAndSignalReady()` → `initialize()` → `webgpuAdapter.isAvailable()` → `executeJavaScript(GPU_PROBE_SOURCE)`
   → `navigator.gpu.requestAdapter()` (June log: ~0.1 s warm) → `_restoreModelSelection()` (probes again only if saved engine is GPU; cached).
   `_readyPromise` resolves here; **the hidden renderer's own `cloud:get-config` awaits it** (`engine-manager.js:745`), so the renderer cannot
   finish its startup before this.
6. `engineReady = true`, tray → `ready`. Hotkey now forwards. `prefetchSelectedModel()` after.

Blocking/sync inventory: `clearLog`, tmp `readdirSync` (×2, second in `engine-manager.js:895`), `loadAppConfig`,
`welcome-config` read, `engine-state.json` read+write, `fs.statSync` per manifest file. All small except the tmp sweep
(unbounded in directory size; Assumed 10–100 ms on a busy `%TEMP%` under Defender). No `execSync`/`wmic` in the main path.
Network awaits: none on the startup path (model prefetch is fire-and-forget).

### 1.2 Ranked startup-time wins

| # | Win | Expected | Confidence |
|---|---|---|---|
| 1 | Stop self-extracting 708 MB on every launch (S3-01): NSIS one-click per-user / dir+zip; or at least `portable.useZip` | **−10…20 s** every launch (measured 12.3–16.4 s LZMA2 decode here; zip 6.8 s) | High that it dominates; Medium on Windows magnitude |
| 2 | Shrink the payload (sherpa CPU bundle = 306 MB = 43 %, `locales` 47 MB → `electronLanguages:["en-US"]`, `dxcompiler.dll` 25 MB, `vk_swiftshader.dll` 5 MB, duplicate `resources/stt`) | proportional: −35…50 % of extraction time if portable stays (−4…8 s) | Medium (product call on the bundled CPU engine) |
| 3 | `createReadStream` `highWaterMark: 1 MiB` in model-server (S3-14) | **−1.3 s per GPU model load** (2.7 s → 1.4 s / 1.2 GB measured) | Verified here; Medium on Windows |
| 4 | Don't gate `_readyPromise` on the informational GPU probe when the saved engine is CPU; resolve after `_restoreModelSelection` | −0.1…0.5 s (June log: probe 0.1 s warm; cold GPU process unknown) | Low-Medium |
| 5 | Create hidden window before welcome window; drop the main-simple tmp sweep (engine-manager already does an age-gated one); defer welcome | −0.05…0.3 s, only on version-change launches for welcome | Low |
| 6 | Pre-warm popup ~2 s after ready | first tray click −0.3…0.8 s (not startup) | Low |

### 1.3 Portable target — cost estimate and alternatives (evidence)

- `dist/win-unpacked` = **708 MB, 94 files** (Electron exe 216 MB; `resources/` 360 MB: `sherpa-onnx-bin` 180, `sherpa_onnx_models` 126,
  `app.asar` 31, `ort` 24; `locales` 47; `dxcompiler.dll` 25). Release exe = 223 MB, payload `app-64.7z` (LZMA2:28, `7z l -slt`).
- `node_modules/app-builder-lib/templates/nsis/portable.nsi` (read): `StrCpy $INSTDIR "$TEMP\${UNPACK_DIR_NAME}"` → **`RMDir /r $INSTDIR`** →
  `File`/`extractEmbeddedAppPackage` → `ExecWait` app → **`RMDir /r $INSTDIR`**. Every launch extracts; every exit deletes 708 MB.
  `NsisTarget.js:247`: `UNPACK_DIR_NAME = unpackDirName || generateKsuid()` — default is **one fixed dir per build**, shared by all launches.
- **Measured (Verified):** `7z x app-64.7z` → 12.26 s wall / 14.75 s CPU (16.4 s with `-mmt=1`, which is how NSIS's single-threaded
  `nsis7z` plugin decodes) on an i9-10980XE; `unzip` of a deflate zip of the same tree → 6.75 s (zip 330 MB). Windows adds Defender
  scanning of 94 new files (incl. a 216 MB exe and 180 MB of sherpa binaries) on every launch — Assumed, typically seconds.
- Docs (electron-builder `PortableOptions`/`useZip`): `useZip` "Use zip instead of 7z (LZMA) for the embedded app package. Only applies to portable targets…";
  `unpackDirName` "If set explicitly to `false`, it will use the Windows temp directory ($PLUGINSDIR) that is unique to each launch…
  Defaults to uuid of build". `oneClick` defaults `true`; `perMachine` defaults `false`.

| Target | Per-launch cost | Trade-off |
|---|---|---|
| `portable` (now) | extract 708 MB (~12–16 s CPU measured) + delete 708 MB on exit; second launches pay it too | single file; shared unpack dir collides across concurrent launches (S3-09/S3-11) |
| `portable` + `useZip:true` | ~6–7 s measured (deflate) | exe ~330 MB; same collisions |
| `portable` + `unpackDirName:false` | same extraction, but private `$PLUGINSDIR` per launch → removes the collision hazard | |
| NSIS one-click, per-user (`oneClick:true, perMachine:false`) | **none** — installed once under `%LOCALAPPDATA%`; cold launch = Electron boot | needs an install step; auto-update path; `app.relaunch()` works |
| `dir` + zip | **none** after the user unzips once | no shortcuts/uninstall; user keeps a folder |

Recommendation: one-click per-user NSIS for daily drivers (keep `portable` as a secondary artifact if "no install" matters).

---

## 2. Findings

Severity order. Each: symptom · evidence · trigger · confidence · fix (smallest → structural) · blast radius · proof.

### S3-01 — HIGH — Portable build re-extracts and deletes 708 MB on every launch (and every second launch)
- **Symptom:** every start (and restart) takes ~10–20 s before our first line runs; a second double-click appears to do nothing for the same time; disk/AV churn.
- **Evidence:** `portable.nsi`: `RMDir /r $INSTDIR` before extract, `ExecWait`, `RMDir /r $INSTDIR` after; `NsisTarget.js:247` default dir = per-build KSUID; `package.json:92 "target": "portable"`; measurements in §1.3.
- **Second-order hazards (Assumed, mechanism Verified in template):**
  (a) a second launch's stub does `RMDir /r` + re-extract into the **same** `%TEMP%\<ksuid>` the *first* instance is running from — Windows locks the running exe/asar, but unlocked files (sherpa binaries/models, `ort/`, locales) can be deleted/overwritten under a live app (CPU engine "binary not found" mid-session);
  (b) quit-then-relaunch races the old stub's trailing `RMDir /r` against the new stub's extraction;
  (c) **`app.relaunch()` is unsafe here**: it re-runs `process.execPath` = the extracted temp exe, and the stub deletes that dir the moment the main process exits (docs: "relaunches the app when the current instance exits … `execPath`"). Any future self-restart watchdog must relaunch `process.env.PORTABLE_EXECUTABLE_FILE` (set by the stub, `portable.nsi`).
- **Confidence:** Verified (decode time measured, template read); Windows magnitude Assumed.
- **Fix:** smallest: `win.target.portable` → add `useZip:true` and `unpackDirName:false`; better: switch daily-driver artifact to NSIS one-click per-user; also trim payload (§1.2 #2).
- **Blast radius:** build config + release workflow asset name (`MVP-Echo Toolbar {version}.exe` in CLAUDE.md release steps); users' userData path unchanged (`%APPDATA%\mvp-echo-toolbar`); NSIS adds uninstall/shortcut handling and an installer SmartScreen prompt.
- **Prove:** time `Start → "Engine ready"` log line (diff of `[ts]` lines) on the XPS for portable vs a `dir` build; `Measure-Command` on the stub with an empty `%TEMP%` and with Defender real-time on.

### S3-02 — HIGH — Engine initialisation has no bound: one hung GPU probe wedges the whole app at "Starting up…"
- **Symptom:** tray stuck on "Starting up…" forever; hotkey ignored; Settings/popup never populate; log ends after `Creating hidden capture window` / `Initializing...`.
- **Evidence:** `webgpu-bridge-adapter.js:276` `const result = await hidden.webContents.executeJavaScript(GPU_PROBE_SOURCE);` — the page script awaits `navigator.gpu.requestAdapter()` (`:48`) with no timeout/race; reached from `engine-manager.js:108` (`await this.webgpuAdapter.isAvailable()`) and `:164`. `initializeAndSignalReady` (`:196`) only resolves `_readyPromise` in `finally`; handlers `cloud:get-config` (`:745`) and `engine:get-state` (`:787`) `await this._readyPromise` forever; `main-simple.js:858` `await engineManager.initializeAndSignalReady()` never returns so `engineReady` (`:861`) is never set. The only guard (`waitForFirstLoad`, `:830`) covers *page load*, not this.
- **Trigger:** GPU process wedged/slow at launch (driver update pending, hybrid-GPU laptop waking the dGPU, TDR in progress, RDP session). The 08 audit's "device loss wedges 15 min" is the in-renderer sibling; this is the main-process half and was **not** in RELIABILITY-PLAN (F10 covers only countdown/preload).
- **Confidence:** Assumed (path Verified by reading; a never-resolving page promise leaves `executeJavaScript` pending by definition; no repro of a hung `requestAdapter`).
- **Fix:** smallest: `Promise.race([executeJavaScript(...), timeout(8000)→{available:false, indeterminate:true}])` in `_probeGpu` (indeterminate is already handled correctly: not cached, not a verdict). Better: (i) same race as a generic `withTimeout` used for every renderer round-trip; (ii) resolve `_readyPromise` right after `_restoreModelSelection` for non-GPU saved engines and run the informational probe afterwards (also S3-startup #4); (iii) after N seconds with `engineReady` false, set tray `error` with reason.
- **Blast radius:** `webgpu-bridge-adapter.js`, `engine-manager.js initialize()`; `test/gpu-probe.test.js` / `webgpu-adapter.test.js` fake `executeJavaScript` — add a never-resolving fake. Risk: a *slow but healthy* cold GPU gets treated as indeterminate → `restore(saved,{gpu:'indeterminate'})` already trusts the saved preference, so low.
- **Prove:** unit test with `executeJavaScript: () => new Promise(()=>{})` asserting `_probeGpu()` settles ≤ timeout and returns `indeterminate:true`; probe in headless Electron by overriding `navigator.gpu.requestAdapter` to never resolve.

### S3-03 — HIGH — Model download chain has no stall timeout/abort, and single-flight turns one stall into a session-long outage
- **Symptom:** GPU model "downloads" at N % forever (laptop slept mid-download, Wi-Fi roam, CDN stall); every later `model:ensure` (switch, retry, restart of the capture window) hangs; tray shows the download state; GPU engine unusable until the app is restarted. (A *failed* prefetch also leaves the record on `downloading` until the renderer retries: `main-simple.js:679-681` only logs.)
- **Evidence:** `model-downloader.js:97 await probe(url, fetchImpl)` (HEAD, no timeout), `:121 for await (const chunk of res.body)` (no stall detection, no `AbortSignal`), `:143 Promise.all(ranges…)` (no overall deadline); `model-store.js:141-154` `inFlight` map returns the pending promise to every caller and only clears in `.finally` — a never-settling promise is never cleared. `main-simple.js:615` `model:ensure` awaits it; renderer waits on the IPC.
- **Probe (Verified, `/tmp/probe-dl2.js`):** fake body that yields 1 KiB then never ends → `ensureModel` still pending after 1.5 s, `a.bin.part` left on disk. Same result by construction for HEAD.
- **Why plausible:** Chromium raises on a dead TCP socket eventually (keep-alive), but a *live* connection that stops delivering (CDN/proxy stall) and half-open sockets after resume have no overall bound anywhere in this chain. Rate not measured (Assumed).
- **Fix:** smallest: per-read watchdog in `drain` (if no chunk for 30 s → `controller.abort()` → throw), `AbortSignal` passed via `fetchImpl(url,{signal})` (net.fetch supports it), and a total deadline per file; on throw the existing catch deletes `.part` and `inFlight` clears. Better: `powerMonitor.on('resume')` aborts the in-flight ensure and lets the renderer retry; expose `ensure` cancel; resumable `.part` (Range from existing length) so a 2.4 GB fp32 stall does not restart from zero.
- **Blast radius:** `model-downloader.js` (+ its 106-test suite uses an injected `fetchImpl` without `signal` — must stay optional), `model-store.js`, `main-simple.js` quit/resume hooks. Risk: aborting a healthy-but-slow link; make the stall window generous and reset on every chunk.
- **Prove:** extend `test/model-downloader.test.js` with a stalling body + fake timers asserting rejection and `.part` removal, and a second `ensureModel` after the rejection starting a fresh download.

### S3-04 — HIGH — Renderer-crash recovery cannot stop a crash loop, and when it does stop it leaves the tray saying "Ready"
- **Symptom:** (a) hidden window respawns forever, each time re-reading the 1.2 GB model (disk + RAM/VRAM churn, "hangs / high memory"); (b) once the cap is hit (or during any rebuild) the tray shows **Ready** while recording is dead.
- **Evidence:** `main-simple.js:416-418` `did-finish-load → rendererCrashCount = 0`; `:429` `if (++rendererCrashCount > MAX_RENDERER_CRASHES) { log('…not recreating hidden window'); return; }`. A crash that occurs *after* the page loaded (the realistic one: OOM/GPU loss during model init) resets the counter on every respawn, so `++` never exceeds 1 → the breaker is dead code for exactly the crashes it exists for. At the cap/on every crash line 427 `trayManager.setState('ready')` — a lie; `engineReady` stays `true` (`:861`) so the hotkey keeps forwarding to a dead/absent window. No dialog, notification or error state. `reason` is not inspected (docs sample ignores `clean-exit`; here a `clean-exit`/`killed` during quit also respawns — S3-11).
- **Confidence:** Assumed (logic certain; no crash repro on Windows).
- **Fix:** smallest: time-windowed budget (docs example: "reloads up to three times within a one-minute cooldown": `recentCrashes++`, decrement via `setTimeout(60_000)`), ignore `clean-exit`, and on exhaustion `setState('error')`, `engineReady=false`, show a `Notification`/`dialog.showErrorBox` with the log path. Better: one `recoverCaptureWindow(reason)` used by crash, `unresponsive` (S3-12) and `capture:request-reload`, with backoff (1 s, 5 s, 30 s), and it re-marks the record's GPU readiness false (`applyModelReady(state,false)`) because the dead renderer can never send `webgpu:model-ready false` (`engine-manager.js:831`) — today the record keeps claiming `ready`.
- **Blast radius:** `main-simple.js` only (+ one `engine-manager` method); renderer already self-initialises from `engine:get-state`.
- **Prove:** extract the crash policy into a pure function (`shouldRecreate(history, now, reason)`) and unit-test the loop case; manual: `hiddenWindow.webContents.forcefullyCrashRenderer()` 5× at 3 s intervals (docs: `forcefullyCrashRenderer()` emits `render-process-gone`) and watch tray/log.

### S3-05 — HIGH — The hotkey path is open-loop; several states leave it permanently dead with no signal
- **Symptom:** Ctrl+Alt+Z does nothing; tray looks normal ("Ready") or "Starting up…" forever.
- **Evidence (`main-simple.js`):**
  - `:813-815` `if (hiddenWindow && !hiddenWindow.isDestroyed()) hiddenWindow.webContents.send('global-shortcut-toggle');` — fire-and-forget. During a rebuild (`hiddenWindow = null`, `:434`) nothing is sent and nothing tells the user; into a window that is still loading the message is dropped because the renderer's `onGlobalShortcutToggle` listener (`preload.js:25-29`) isn't registered yet. `shortcutActive` then blocks 500 ms. `engineReady` is **never reset** after `render-process-gone` / reload, so the gate at `:794` stays open.
  - `startupFailed = true` (`:832`) is terminal: nothing ever clears it, so a window that finishes loading late (S3-08) or a recreated window (S3-04) can never make the hotkey work again until process restart.
  - Engine init hung (S3-02): gate never opens.
  - Re-entrancy during processing/download/switch is handled in the renderer, not here; main never double-fires (debounce always resets via `setTimeout`, cannot stick).
- **Confidence:** Assumed (reading; `send`-before-listener drop is standard Electron IPC behaviour, not reproduced here).
- **Fix:** smallest: set `engineReady=false` in the crash handler and `true` again on the rebuilt window's `did-finish-load` + engine-state sync; when a press is dropped, flash tray `error` and `log`. Better: renderer acknowledges the toggle over IPC (`tray:update-state` already flows back) — if no `recording/processing` state change within ~1.5 s, main tray→`error`, reloads via the S3-04 recovery path.
- **Blast radius:** `main-simple.js` handler + crash handler; renderer ack uses an existing channel (`updateTrayState`). Risk: false positives while mic permission prompt/warm-up (renderer's "readiness gate"); use a generous timeout and only escalate after two consecutive misses.
- **Prove:** fake `hiddenWindow` object with a `send` spy; sequence crash → press → assert tray `error` and no `shortcutActive` lockout; manual forced-crash test as in S3-04.

### S3-06 — MEDIUM — Hotkey registration failure is only logged; no retry, no user signal
- **Evidence:** `main-simple.js:822-826` `if (!ret) { log('Global shortcut … registration failed'); }`; tray then goes to `ready` (`:862`). Docs (`globalShortcut.register`): "When the accelerator is already taken by other applications, this call will silently fail." No UI to change the shortcut exists (`app-config:set` of `shortcut` needs a restart, S3-20).
- **Symptom:** app looks perfectly healthy, hotkey never works for the whole session (another app grabbed Ctrl+Alt+Z first, or a not-yet-exited previous instance still held it — see S3-09/S3-11).
- **Confidence:** Assumed (docs-backed; not forced on Windows).
- **Fix:** smallest: on `false` set tray `error` with tooltip "Hotkey <label> is in use" and open the popup once; retry registration every ~10 s and on `powerMonitor` `resume`/`unlock-screen` (docs: those events exist on Windows) until `globalShortcut.isRegistered(accel)`. Better: fallback accelerator list + Settings control.
- **Blast radius:** `main-simple.js`; `tray-manager.js` STATES already has `error`.
- **Prove:** unit-test with a stub `globalShortcut.register` returning `false` then `true`; manual: hold the accelerator with AutoHotkey.

### S3-07 — MEDIUM — A bad `shortcut` in `app-config.json` turns startup into a zombie that also holds the single-instance lock
- **Symptom:** after a hand-edit/partial write, the app appears not to start (no tray at all, or tray stuck on "Starting up…" with no hotkey); relaunching does nothing because the zombie owns the lock.
- **Evidence:** `loadAppConfig()` (`:136-147`) merges parsed JSON with **no type validation**; `:686 shortcutDisplayLabel(appConfig.shortcut)` calls `accelerator.replace(...)` — `null`/non-string throws `TypeError` *before the tray exists*; an unparsable string throws at `:784` `globalShortcut.register`. The whole `whenReady` callback is an `async` arrow with no `try/catch`: the rejection is swallowed by the global `unhandledRejection` logger (`:98`), startup stops, process stays alive.
- **Verified (headless Electron 43.4.0):** `globalShortcut.register('')`, `'Foo+Bar'`, `'Ctrl+Alt+'`, `null` → **throw** `Error processing argument at index 0, conversion failure from …`; `(null).replace` → `Cannot read properties of null`. (`register('CommandOrControl+Alt+Z+Z')` returned `true`, so "valid" is looser than expected.)
- **Fix:** smallest: validate `typeof shortcut==='string'` and wrap `register` in `try/catch`, falling back to the default accelerator and logging. Better: wrap the entire `whenReady` body so any throw lands the tray in `error` with the log path (also unblocks `_readyPromise` via `abortInitialization`); write config atomically (tmp+rename).
- **Blast radius:** `main-simple.js` startup only; `app-config:set` already accepts arbitrary `updates` — validate known keys there too.
- **Prove:** the probe above; add a test feeding `{shortcut:null}`/`{shortcut:'Foo+Bar'}` through a factored `resolveShortcut(config, register)`.

### S3-08 — MEDIUM — The 15 s first-load deadline is a permanent verdict
- **Evidence:** `waitForFirstLoad(win, timeoutMs = 15000)` (`:259`); on timeout `main-simple.js:831-842` sets `startupFailed=true`, tray `error`, `abortInitialization`, **`return`** — engine init is never run, and nothing listens for the late `did-finish-load`.
- **Symptom:** a slow cold start (first launch after boot with Defender scanning the extracted 708 MB, S3-01) exceeds 15 s once → app dead for the session though the window loads at 17 s.
- **Confidence:** Assumed (the 15 s is arbitrary; load time on a loaded laptop unmeasured; with S3-01 the page is *loaded from* freshly written files).
- **Fix:** keep the timeout as a *warning*: on timeout log + tray `starting`, keep the listener, run the init when load eventually fires; only declare failure on `did-fail-load`. Also share one `bootEngine()` between first start and the S3-04 recreation path.
- **Blast radius:** `main-simple.js` startup; `abortInitialization` stays for real load failures.
- **Prove:** fake window whose `did-finish-load` fires after the timeout; assert engine init still runs and `engineReady` becomes true.

### S3-09 — MEDIUM — A second launch damages the running instance *before* the single-instance lock is checked
- **Symptom:** double-clicking the exe again (the normal "wake the tray app" gesture) (a) erases the running instance's log — including the evidence of the hang you wanted to investigate; (b) can delete the in-flight recording's temp file → that transcription fails.
- **Evidence:** `main-simple.js:105 clearLog();` (`fs.writeFileSync(logPath,'')`, `logger.js:109`) and `:108-116` sweep of **all** `mvp-echo-audio-*.webm` in `os.tmpdir()` regardless of age, both **before** `requestSingleInstanceLock()` at `:172`. The running instance writes `mvp-echo-audio-<ts>-<hex>.webm` in `engine-manager.js:442-454` and ffmpeg reads it (`:465`). Single instance is also re-checked with no user feedback: the loser calls `app.quit()` silently (`:176`).
  Electron docs (`second-instance`): an instance is "second" if it shares `userData` (and on Windows, the same exe name) — the lock itself is correct; ordering is the bug. Portable adds: the loser has already paid S3-01 and re-extracted into the shared dir.
- **Confidence:** Assumed (ordering certain by line numbers; live repro blocked: headless Electron segfaults on `BrowserWindow` without `offscreen`, see §5).
- **Fix:** smallest: move `clearLog()`, the sweep and `new EngineManager()/TrayManager` below the lock check (`if (!gotTheLock) return;` first). Better: delete the main-simple sweep entirely (engine-manager's `_cleanupOrphanedTempFiles` is age-gated at 5 min) and use an app-specific temp subdirectory.
- **Blast radius:** `main-simple.js` top 20 lines; `second-instance` handler unchanged; requires `log()` before lock to be a no-op or buffered (it's queue-based, fine).
- **Prove:** unit/integration: spawn two electron processes with a shared `userData`/`TMPDIR`, assert the second leaves the log and a fresh-mtime fake `.webm` intact.

### S3-10 — MEDIUM — Download progress is broadcast per network chunk, to every window, as a full state record
- **Symptom:** during the (visible) GPU prefetch/first-run download the main thread is saturated with IPC, so the hotkey/tray/popup lag exactly when users press the hotkey "mid-download" (BRIDGE caveat).
- **Evidence:** `model-downloader.js:102 bump = (n) => { loaded += n; onProgress?.(…) }`, called per chunk (`:125`); `model-store.js:198 report` forwards each; `main-simple.js:632-634 onProgress → engineManager.reportDownloadProgress`; `engine-manager.js:424 this._applyState(applyDownloadProgress(...))`; `applyDownloadProgress` always returns `{...state, rev+1}` (`engine-state.js:222`); `_applyState` (`:393-397`) always calls `_broadcastState` → `win.webContents.send('engine:state', state)` to hidden+popup+welcome (`main-simple.js:851-855`). There is **no throttle or dedupe** anywhere. (tray-manager's comment "~100 of those per download" is not what the code does.)
- **Verified:** a 64 KiB-chunk body invokes `onProgress` **4096×/256 MB ⇒ ~18.9 k calls per 1.24 GB** (`/tmp/probe-dl.js`). Real chunk size from `net.fetch` bodies is Assumed (16–64 KiB); at 50–100 MB/s that is ~1–5 k broadcasts/s ×(1–3 windows). Each renderer broadcast also re-enters `applyEngineState`, which calls `initWebGpuOrchestrator()` whenever `engine==='webgpu' && !isReady()` (`CaptureApp.tsx:~263`) — relies on renderer-side guards (BRIDGE lesson 3).
- **Fix:** smallest: throttle at the resource — `model-store.report` emits at most every 100 ms and on pct change. Better: `applyDownloadProgress` returns the *same object* when `pct` is unchanged and `_applyState` skips broadcast when `state === this.state`.
- **Blast radius:** `model-store.js` / `engine-state.js` (+ `test/download-progress.test.mjs`); must still guarantee a final 100 %.
- **Prove:** count `_broadcastState` calls in a test driving a fake 1.2 GB body; target ≤ ~100.

### S3-11 — MEDIUM — Quit is not bounded and not guarded; things get recreated or left behind
- **Symptom:** "quit" takes many seconds or seems ignored, the tray vanishes while the app lives, relaunch silently fails, 1–2.4 GB `.part` or 300 MB temp dir left behind.
- **Evidence:** `main-simple.js:883-890` `before-quit` destroys the tray first, calls `modelServer?.close().catch(...)` un-awaited, sets **no `isQuitting` flag**. Docs (`app.quit()`): "Try to close all windows. The `before-quit` event will be emitted first… It is possible that a window cancels the quitting"; (`app.exit`): "`before-quit` and `will-quit` events will not be emitted". Consequences:
  1. If a close is cancelled/blocked, the tray is already gone (zombie without UI); the hidden renderer holds a 1.2 GB GPU model and unload can be slow; **no force-exit watchdog**.
  2. `render-process-gone` (`:424`), `capture:request-reload` (`:985`) and `countdown:update` → `createPopupWindow()` (`:1036`) can create windows *during* shutdown (no guard).
  3. In-flight downloads are never aborted (`model-downloader.js` has no abort) → process exit leaves `<file>.part` (≤1.2 GB / 2.4 GB). Nothing cleans foreign `.part`: `pruneOtherVariants` (`model-store.js:104-118`) removes only completed names, never `*.part`, and `downloadFile` only removes the `.part` of the *same* file (`:95`).
  4. `sherpa-onnx`/`ffmpeg` children (`local-sidecar-adapter.js:96`, `engine-manager.js:972`) are untracked; a quit mid-transcription lets them run ≤120 s and, under portable, the stub's `RMDir /r` cannot delete the running `.exe` (temp litter, S3-01).
  5. Second launch while the first is exiting/hung: the loser exits silently (`:176`) — the user sees nothing happen.
- **Confidence:** Assumed.
- **Fix:** smallest: `let quitting=false; app.on('before-quit', ()=>{ quitting=true; setTimeout(()=>app.exit(0), 5000).unref(); … })` and `if (quitting) return` in the recreation paths; abort in-flight downloads. Better: central `shutdown()` that aborts downloads, kills tracked children, destroys windows explicitly, flushes log, then `app.exit`. Keep `will-quit` for `unregisterAll`. Remember `app.exit` skips `will-quit` → unregister/flush inside `shutdown()`.
- **Blast radius:** `main-simple.js`, `model-downloader` abort plumbing (shared with S3-03), adapters' child tracking.
- **Prove:** manual: start a download, quit, assert process gone ≤ 5 s and no `.part`; unit test `shutdown()` with fakes.

### S3-12 — MEDIUM — No observers for the failures that actually produce "it just stopped"
- **Evidence:** `/usr/bin/grep -rn "powerMonitor\|child-process-gone\|'unresponsive'" app/main` → **no matches**; `render-process-gone` exists only for `hiddenWindow` (`:424`); popup and welcome windows have none.
- **Consequences:** (1) GPU/utility process death (docs: `child-process-gone` types include `GPU` and utility e.g. `Audio Service`) is invisible — no log line, no re-init nudge; (2) a hung hidden renderer (`unresponsive`; docs recommend `forcefullyCrashRenderer()` + `reload()`) is never recovered — the renderer's own 25 s/60 s watchdogs cannot fire if its JS thread is the thing that hung; (3) a crashed popup renderer leaves a blank always-on-top window that tray clicks keep re-showing; (4) sleep/lock/resume: no `suspend`/`resume`/`lock-screen`/`unlock-screen` handling (docs list them for Windows) — hotkey registration is probably fine (RegisterHotKey survives sleep; Assumed), but downloads (S3-03), `_gpuCapability` (probed once, `webgpu-bridge-adapter.js:182` caches until `webgpu:check-availability`) and the mic stream (renderer idle-release mitigates in `keep-ready` mode, Assumed) go stale; a GPU/adapter change (dock/undock, RDP) is never re-probed.
- **Confidence:** Assumed (absence Verified by grep; effects reasoned).
- **Fix:** smallest: log-only listeners (`app.on('child-process-gone')`, `webContents.on('unresponsive'|'responsive')`, popup/welcome `render-process-gone`, `powerMonitor` suspend/resume/lock/unlock) — the log is how this owner diagnoses. Better: wire them to the S3-04 recovery helper and send a `power:resume` IPC so the renderer can re-validate mic/GPU; call `refreshGpuCapability()` on resume.
- **Blast radius:** `main-simple.js` (+ optional preload channel and renderer handler — renderer reviewers own that side). `powerMonitor` requires `app.whenReady()`.
- **Prove:** log lines appear when a GPU process is killed (`taskkill /f` on the `--type=gpu-process`), and after sleep/resume.

### S3-13 — MEDIUM — `countdown:update` can hang forever and leaves the popup stuck (STILL OPEN from raw/01 & F10)
- **Evidence:** `main-simple.js:1035-1038` `createPopupWindow(); await new Promise((resolve) => popupWindow.once('ready-to-show', resolve));` — no failure path, no timeout, and `closed`/load-failure never fires `ready-to-show`. `countdownActive = !!data.active` (`:1032`) is only ever cleared by a later call from the renderer; if the capture renderer dies mid-countdown (S3-04) it stays `true`, and the popup `blur` handler (`:481`) is disabled for good → an `alwaysOnTop` popup that can't be dismissed by clicking away. The crash handler does not reset it.
- **Confidence:** Assumed.
- **Fix:** smallest: race `ready-to-show` with `closed` and a 3 s timer, return `{success:false}`; reset `countdownActive=false` in the crash handler and on popup `hide`. Better: reuse `waitForFirstLoad`; pre-create the popup after ready (S3-18).
- **Blast radius:** `main-simple.js` only.
- **Prove:** fake popup whose `ready-to-show` never fires → handler resolves ≤ timeout.

### S3-14 — LOW — Model server streams with a 64 KiB highWaterMark: model load is ~2× slower than necessary
- **Evidence:** `model-server.js:187 fs.createReadStream(target, { start, end })`. **Verified** (`/tmp/probe-srv.js`, 1.2 GB over loopback, same process client): default 2.6–2.9 s (~460 MB/s) vs `highWaterMark: 1<<20` **1.38 s (~910 MB/s)**.
- **Why it matters:** every restart / window recreation / `capture:request-reload` re-reads 1.2 GB through the main-process event loop (19 k chunk callbacks at 64 KiB).
- **Fix:** `{ start, end, highWaterMark: 1 << 20 }`. **Blast radius:** one line; `test/model-server.test.js` unaffected (range correctness). **Prove:** the probe above; Windows: time `source=disk` → `orchestrator ready` in the capture log.

### S3-15 — LOW — Range responses are not validated (a Range-ignoring mirror costs 8× the bytes before failing)
- **Evidence:** `model-downloader.js:145 if (!res.ok) throw …` accepts `200`; `drain` writes the whole body at `offset` and never stops at `end`; per-range byte counts are never checked. `MVP_MODEL_BASE` (`model-store.js:32`) allows arbitrary mirrors. **Verified:** a server answering `200` full body to every Range request made the downloader read **8.0× the file** and fail only at the final size check (`size mismatch … expected 8388608 got 15728640`). Safe (no corrupt file is kept) but wasteful, and a short body that still ends at the right max offset leaves a zero-filled hole that passes the size check (HTTP framing normally prevents it; no defence-in-depth).
- **Fix:** require `res.status === 206` (or fall back to single stream), track bytes per range and assert `== end-start+1`, stop reading at `end`. **Blast radius:** `model-downloader.js` + its test double (returns no `status`; keep tolerant). **Prove:** the probe in `/tmp/probe-dl2.js` becomes a test.

### S3-16 — LOW — `.part` files outlive their purpose and there is no free-space check
- **Evidence:** see S3-11 #3; `ensureModel` has no `fs.promises.statfs` pre-check, so disk-full (ENOSPC on `handle.write`, `model-downloader.js:123`) surfaces after downloading up to the whole file; `model:ensure` returns `{success:false,error:'ENOSPC…'}` (structured, good). Concurrent drains after the first failure keep reading until their next write fails on the closed handle (bounded, no unhandled rejection since `Promise.all` has attached handlers — refuted as a leak).
- **Confidence:** Assumed. **Fix:** sweep `*.part` at `ensureModel` start (not just the same name) and after `pruneOtherVariants`; `statfs` precheck with `expectedBytes`. **Blast radius:** `model-store.js`. **Prove:** test with a temp dir containing a stale `.part` of another variant.

### S3-17 — LOW — CPU-path audio is shipped over IPC as a JS number array; main blocks proportional to length
- **Evidence:** `CaptureApp.tsx:621 Array.from(new Uint8Array(audioBuffer))` → `ipcMain.handle('processAudio')` (`engine-manager.js:805`) → `Buffer.from(audioData)` (`:452`). MediaRecorder uses its default Opus bitrate (`AudioCapture.ts:175 new MediaRecorder(this.stream)`, no `audioBitsPerSecond`). **Measured** (V8 serialize/deserialize, same serializer Electron IPC uses; `Buffer.from(array)` on the receiving side): 1.2 M elements (~1.2 MB ≈ 1 min at ~128 kbps) → deserialize 54 ms + `Buffer.from` 62 ms; 9.4 M (the 590 s auto-stop) → **~350 ms + ~470 ms ≈ 0.8 s** with the main thread blocked (tray/hotkey/IPC). Typical 8 s dictation: ~10 ms. GPU path does not use this IPC.
- **Fix:** send the `ArrayBuffer`/`Uint8Array` directly (structured clone copies memcpy-fast); `Buffer.from(arrayBuffer)`. **Blast radius:** `CaptureApp.tsx` call + handler (`audioArray.length` log at `:806` must change); renderer reviewers own the former. **Prove:** the timing script; replay a 10-minute WAV and compare main-thread stall via `performance.eventLoopUtilization`.

### S3-18 — LOW — Startup ordering/redundancy
- Two full `os.tmpdir()` listings per launch (`main-simple.js:108`, `engine-manager.js:895`); the first runs even on losing instances (S3-09).
- `showWelcomeWindow()` (`:760`) precedes `createHiddenWindow()` (`:773`) — the critical-path window waits for a second renderer to be constructed (only on launches where the welcome isn't dismissed).
- Popup is created lazily on first tray click/countdown (`:443`), so the first click pays window+renderer creation (~0.3–0.8 s Assumed) and the first countdown creates a renderer *during a recording* (`:1036`).
- Fix/Blast/Prove: reorder; delete the main-simple sweep; `setTimeout(createPopupWindow, 2000)` after ready. Confidence Assumed; magnitude ≤ 0.3 s startup.

### S3-19 — LOW — Dictated text is written to the always-on log (privacy vs. "audio never leaves the machine")
- **Evidence:** `local-sidecar-adapter.js:114 log(\`…stdout [...]: ${stdout.trim()}\`)` and `:125 log('LocalSidecarAdapter: parsed text: "' + text + '"')` → `logger.js` → `%TEMP%\mvp-echo-toolbar-debug.log` (world-readable to local processes, 5 MB rolling, unconditional). Not a reliability bug; flagged because the owner pastes logs into issues (see `main-simple.js:637` comment). **Fix:** log length only unless `--diag`. Confidence Assumed (reading). Logger itself: unbounded growth — **refuted** (5 MB cap with keep-half, `logger.js:42-52`); unwritable dir — **refuted as a hazard** (every call is try/caught, queue drains, `console.log` swallows EPIPE).

### S3-20 — LOW — Config durability and IPC input hardening
- `fs.writeFileSync` of `app-config.json`, `welcome-config.json`, `engine-state.json`, adapter configs is non-atomic (power loss/crash mid-write → truncated JSON → silent reset to defaults; `loadAppConfig` then *overwrites* the broken file, `:154-159`). Use write-tmp + `renameSync`.
- `app-config:set` (`:1110`) persists any keys (incl. a `shortcut` that only takes effect after restart — raw/01 P3, still open) with no validation (S3-07).
- Handlers that can reject unstructured (violates `electron.md` "always return `{success,…}`"): `popup:copy-and-close` (`clipboard.writeText` untried, `:1014`), `processAudio` (`audioArray.length` outside the `try`, `engine-manager.js:806`), `webgpu:store-transcription` (`result.text` on null, `:858`), `cloud:configure` (`config.endpointUrl`). Renderer `invoke` receives a rejection, not `{success:false}`. Confidence Assumed.

---

## 3. Question-by-question summary

1. **Startup:** §1. The dominant cost is not in `main-simple.js` at all — it is the portable stub (S3-01). Inside the app the critical path is hidden-window load (~2 s on E28 per old log) + a ~0.1 s probe; nothing awaits the network.
2. **Restart/quit:** model server closes (un-awaited, fine), tray destroyed, shortcuts unregistered at `will-quit`, log flushed. Gaps: no download abort / `.part` cleanup, no child tracking, no `isQuitting` guard or force-exit, tray destroyed before quit is certain (S3-11). Single-instance lock is the correct mechanism (docs match: shares `userData` + exe name) but runs after destructive side effects (S3-09) and exits silently. Second launch mid-download: loser exits; it may delete the running instance's temp audio and erase its log; download itself is unaffected (separate process state). Quit mid-download leaves `.part` (S3-11/S3-16).
3. **Crash survival:** hidden renderer crash → rebuilt (good) but breaker is ineffective and the tray lies (S3-04), hotkey open-loop (S3-05). GPU/utility crash, unresponsive window, popup/welcome crash: unobserved (S3-12). Main `uncaughtException`/`unhandledRejection`: logged and swallowed (`:95-100`; Electron's default dialog is suppressed when a custom listener exists — confirmed by `lib/browser/init.ts` snippet in docs) — intentional for a tray app, but it is exactly what converts S3-07/S3-02 into silent zombies; there is no error state surfaced.
4. **Sleep/resume/display/mic/lock:** no handling at all (S3-12). Stale after resume: in-flight downloads (S3-03), `_gpuCapability`, possibly the mic stream; model-server socket is fine (listening socket survives sleep; Assumed).
5. **Hotkey path:** synchronous handler, no awaits that can stall it; the weaknesses are gating/ack/registration (S3-05, S3-06).
6. **Model stack:** S3-03, S3-10, S3-14, S3-15, S3-16. Range handling in `model-server.js` `parseRange` is correct for `a-b`, `a-`, `-n`, unsatisfiable → 416, multi-range → full file; `Content-Length` exact; read stream is destroyed on socket close (`:191-192`); `Host` + token checks fine. No unbounded wait or leak found server-side beyond the highWaterMark cost.
7. **IPC:** S3-17, S3-20, S3-13; `copy-to-clipboard` is retry-bounded and structured; `diag:*` async and diag-gated.
8. **logger.js:** sound (single in-flight append, 5 MB keep-half, errors swallowed). Issues are external: second instance truncation (S3-09), transcript text content (S3-19).

## 4. Refuted before listing (so they are not re-raised)
- Tray icon lost on Explorer restart — Electron's Windows tray re-adds on `TaskbarCreated`; no finding.
- `console.log` EPIPE loop via the logger/`uncaughtException` handler — Node's console swallows stdout errors.
- Race where a stale concurrent download drain corrupts a *retried* `.part` — old drains write to a closed `FileHandle` (EBADF), the retry opens a fresh handle.
- `shortcutActive` getting stuck — always reset by `setTimeout`.
- `waitForFirstLoad` early-return race — `loadFile` is already in flight (`isLoading()` true).
- `backgroundThrottling:false` — docs: keeps timers/rAF unthrottled for hidden windows; correctly set on the capture window only. `show:false` windows report visibility `visible`.

## 5. Probes run (all read-only; files in `/tmp`, nothing in the repo changed)
- `7z x` / `unzip` timing of the shipped payload (§1.3).
- `/tmp/probe-dl.js` (progress call count), `/tmp/probe-dl2.js` (stall, Range-ignoring server), `/tmp/probe-srv.js` (highWaterMark), inline V8 serialize timing (S3-17).
- `/tmp/probe-el/main.js` under Electron 43.4.0 headless (`--ozone-platform=headless`): accelerator parsing (S3-07).
- Attempted two-instance repro of S3-09: the full app **segfaults** on `BrowserWindow` creation headless without `offscreen` (exit 139) on this box, so S3-09 stays Assumed. Existing tests for logger/model-server/downloader/store/tray: 106/106 pass.
