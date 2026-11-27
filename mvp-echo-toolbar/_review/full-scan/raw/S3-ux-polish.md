# S3 — UX polish and perceived speed (read-only review, commit 3b3bf4e, v3.1.0)

Scope: renderer popup/welcome/settings, tray, window creation, clipboard, sounds. Confidence marks:
**Verified** = observed, **Tested** = a test covers it, **Assumed** = from reading code. Nothing here was run
(headless Linux box); every finding is **Assumed** unless noted. Known items (#10, #12) are not re-litigated.

Paths are relative to `mvp-echo-toolbar/` (inner project). `M` = `app/main/main-simple.js`, `C` = `app/renderer/app/CaptureApp.tsx`.

---------------------------------------------------------------------------------------------------

## 1. STATE COMMUNICATION MATRIX

Legend: OK = clear signal. WEAK = signal exists but ambiguous. NONE = no user-visible signal. Tray icons are only 5 PNGs
(`app/main/icons`): ready(blue) recording(red) processing(orange) done(green) error(red/other). `starting`, `downloading`
and `processing` all reuse the SAME orange icon (`tray-manager.js:17,26`), distinguished only by tooltip text.

| State | Tray icon | Tray tooltip | Popup text | Sound | Verdict |
|---|---|---|---|---|---|
| Launching (exe double-click to tray) | none until `whenReady` (`M:~740` tray create); portable exe self-extracts first | n/a | Welcome window (`M:749-757`) if not dismissed, else nothing | none | **NONE** for the extract phase; welcome is accidental feedback (S-1) |
| Engine init (probe adapters) | orange `starting` (`M:777`) | "Starting up..." (`tray-manager.js:17`) | "Connecting…" until first record (`engine-status-label.ts:399`) | none | OK-ish (orange, tooltip) |
| Model downloading | orange `downloading` (`C:250-262`) | "Downloading GPU model... 47%" (`tray-manager.js:26`+detail) | "Downloading GPU model — 47%" (`engine-status-label.ts:413`) + card % (`SettingsPanel.tsx:75`) | none | OK (best-covered state) |
| **Model loading (warm ~20 s)** | **BLUE `ready`** — `baseline = status==='downloading' ? 'downloading' : 'ready'` (`C:250`) | **"Ready (Ctrl+Alt+Z)"** | "Loading GPU model…" (only if popup opened) | none | **MISLEADING** (UX-01) |
| Ready | blue | "Ready (Ctrl+Alt+Z)" (configured label) | "No transcription yet / Press Ctrl+Alt+Z" (hardcoded, `TranscriptionDisplay.tsx:68`) | none | OK |
| Press while model loading/downloading | flashes orange `starting` 3 s then baseline (`C:752-755`) | "Starting up..." | `plan.reason` ("GPU model still loading — it will be ready shortly") goes to `console.warn` ONLY (`C:747`) | none | **WEAK** — maintainer's own note admits it (UX-02) |
| Press while GPU `unusable` | red `error` flash 3 s (`C:752`) | "Error" | reason "GPU unavailable — select the CPU engine in Settings to record" console-only; popup status shows `state.reason` only if opened | none | **WEAK** (UX-02) |
| Recording (key down to mic live) | red `recording` immediately on press (`C:~730`) | "Recording..." | none (popup not shown) | none until mic live | **MISLEADING 0.1-2 s** — red before mic is live; documented trade-off |
| Mic live | red re-asserted (`C:424`) | "Recording..." | none | rising 2-note chirp, gain 0.07 (`start-sound.ts`) | OK if audible; no volume/mute setting (UX-12) |
| Mic warming up (dead window) | red | "Recording..." | none | none (chirp delayed to live) | OK by design |
| Recording >9 min | red | "Recording..." | popup FORCE-SHOWN + FOCUSED, big countdown (`M:1036-1048`) | warble | focus steal (UX-08); countdown shows "0:00" first second (UX-15) |
| Processing | orange (`C:505`) | "Processing..." | none | none | OK (fast; ~1 s). No cue the stop press registered other than icon |
| Done / copied | green flash 3 s (`C:~578`) | "Copied!" | text only if popup opened | single 880 Hz ding, gain 0.08 (`completion-sound.ts`) | OK |
| Done but clipboard write failed | red `error` flash | "Error" | text stored, shown if popup opened | warning warble (`C:584`) | OK-ish (cue exists; no on-screen text) |
| **Empty result / no speech** | orange then straight to blue `ready` (`C:597-598`) | "Ready" | popup (CPU path) shows "No transcription yet" because empty text overwrites last (`engine-manager.js:483`) | **none** | **NONE** — identical to "nothing happened" (UX-03) |
| Transcription error (CPU/remote) | red `error` flash 3 s (`C:~633`) | "Error" (no reason) | nothing; `result.error` is console-only | **none** (only the clipboard-fail path has a sound) | **WEAK** (UX-04) |
| Processing >60 s safety timeout | `resetState` -> blue `ready` (`C:519-524`) | "Ready" | nothing | none | **NONE** — job silently discarded |
| No mic / permission denied / device busy | red `error` flash (`C:785-790`) | "Error" | nothing; permission handler auto-grants (`M:~733`) so Windows-level privacy block surfaces only as a thrown gUM | **none** | **WEAK** (UX-04) |
| Mic lost mid-recording | red flash | "Error" | nothing | warble (`C:~678`) | OK-ish |
| Engine switching | n/a | n/a | card "Switching..." (`SettingsPanel.tsx:99`) | none | OK (only inside Settings) |
| Offline / download fails | prefetch: logged "(not fatal)" (`M:~690`); tray returns to blue | "Ready" | stuck card / "loading" (known #12) | none | **NONE** beyond #12 |
| Remote endpoint unreachable at test | n/a | n/a | "Unreachable"/raw error string (`engine-status-label.ts:393`) | n/a | OK; raw text (UX-10) |
| GPU / device lost mid-session | stays blue (baseline rule) | "Ready" | popup status only | none | **NONE** (console.error only, `inference-orchestrator.ts:178`) — next press = silent 3 s orange flash |
| Hotkey registration failed | blue | **"Ready (Ctrl+Alt+Z)"** | none | none | **MISLEADING / NONE** — log only (`M:822-823`) (UX-05) |
| Hotkey press while processing / start in flight | no change | no change | none | none | **NONE** — press silently dropped (`C:695`) (UX-06) |
| Startup failed (capture window didn't load) | red `error` (`M:~838`) | "Error" | status "Connecting…"/error only if popup opened | none | **WEAK** — no reason string anywhere user-visible |
| Second instance launched | n/a | n/a | existing popup toggles open (`M:183-196`) | none | OK (acts as "I'm already running"); toggle can also hide it |
| Quitting | tray removed | n/a | none | none | OK (expected); quit mid-processing drops the job silently |

Net: **ready/recording/processing/done/downloading are communicated; every failure, wait-that-is-not-a-download, and
empty outcome is either silent or a 3-second orange/red flash whose reason lives only in a log file.**
Compounding it: on Windows 11 new tray icons start in the overflow flyout, so the primary feedback channel (icon colour)
is invisible by default; the welcome screen tells the user to drag it out (`WelcomeScreen.tsx:~38`). Sounds are the only
fallback and they are fixed, quiet, un-mutable.

---------------------------------------------------------------------------------------------------

## 2. FINDINGS (rough edges / ease of use)

### UX-01 [HIGH] Tray says "Ready" while the GPU model is still loading (or unusable)
- Symptom: after launch (and after any GPU re-init) the tray is blue, tooltip "Ready (Ctrl+Alt+Z)", for the ~20 s model warm; the first press does nothing visible except a 3 s orange flash. Same for `unusable` (until first press).
- Evidence: `C:250` `const baseline = state.status === 'downloading' ? 'downloading' : 'ready';` — `loading` and `unusable` map to `ready`. `engineReady = true` is set before the model loads (`M:~858`, tray `ready` at `M:862`). `engine-status-label.ts:424` already has the honest "Loading GPU model…" — popup only.
- Confidence: Assumed (code reading; consistent with the maintainer's own "blocked press says wrong thing" note, PLAN.md:77).
- Fix options: (a) add `loading` to the baseline mapping -> `'starting'` with tooltip "Loading GPU model..." (3 lines in `C:250`, `tray-manager.js` STATES.loading reusing the orange icon); (b) also map `unusable` -> `error`. Smallest = (a).
- Blast radius: `CaptureApp.tsx:245-265`, `tray-manager.js` STATES, `test/tray-manager.test.js`. Risk: tray flicker if status oscillates — the existing `trayPaintedRef` dedupe covers it.
- Verify: launch with GPU selected and cold model; watch tray during first 20 s; unit test baseline mapping.

### UX-02 [HIGH] "Why can't I record" reason is console-only
- Symptom: press hotkey during load/download/unusable GPU -> brief orange/red flash, no sound, no text. User concludes the app is broken ("hangs ... or appears to").
- Evidence: `C:747` `console.warn(\`CaptureApp: not recording — ${plan.reason}\`);` then only `trayFlashRef.current('error'|'starting')` (`C:752-755`). `plan.reason` strings exist and are good (`capture-plan.ts:103-109`).
- Confidence: Assumed.
- Fix (smallest first): (1) play `playWarningSound()` on a blocked press so there is an audible "refused"; (2) send `plan.reason` to main and set the tray tooltip detail (`setState('starting', reason)` — `detail` param already exists, `tray-manager.js:104`); (3) show a small non-focus toast/popup (`showInactive`) with the reason for 4 s.
- Blast radius: `C:745-757`, `tray-manager.js`, optionally main popup code. Low.
- Verify: press during download and during unusable; expect sound + tooltip text.

### UX-03 [HIGH] Empty result / "no speech" is silent and looks like success-then-nothing
- Symptom: say nothing (or mic muted) -> tray flips orange -> blue, no sound; user pastes and gets the PREVIOUS clipboard content, believing it is the new dictation (silent wrong-paste risk).
- Evidence: `C:597-599` `ilog('∅ no speech …'); electronAPI.updateTrayState('ready');` and the standard path `C:~643-646` same. CPU path additionally overwrites the popup recall with "": `engine-manager.js:483` `this.lastTranscription = result.text;` (WebGPU path stores only non-empty, `:858` is unconditional but only called on non-empty).
- Confidence: Assumed.
- Fix: distinct "nothing heard" cue (a short low two-tone, or reuse warning at low volume) plus tray flash with tooltip "No speech heard" (new STATES.empty reusing orange; or error icon 1 s). Guard `engine-manager.js:483` with `if (result.text)`.
- Blast radius: `C:595-600,640-650`, `tray-manager.js`, `engine-manager.js:483`, new tiny sound. Low.
- Verify: record silence on both GPU and CPU paths; popup still shows previous text.

### UX-04 [HIGH] Errors have no sound and no reason; permission/mic failures are invisible
- Symptom: mic blocked in Windows privacy settings, transcription error, remote error -> red flash 3 s, tooltip "Error". Nothing says why or what to do.
- Evidence: start failure `C:785-790` (`console.error` + `trayFlashRef('error')`); transcription failure `C:~630-634`; `performStop` catch `C:~655-660`. No `playWarningSound()` in any of these (it exists only on clipboard-fail `C:584` and capture-lost `C:679`). Tray tooltip is the constant "MVP-Echo - Error" (`tray-manager.js:21`). `result.error` carries `error.message` (`engine-manager.js:510`) but is dropped.
- Confidence: Assumed.
- Fix: (1) warning sound on every error flash (put it inside a wrapper `flashError(reason)`); (2) pass a short human reason as tray tooltip `detail` ("Microphone blocked - check Windows privacy settings", "Transcription failed"); (3) classify gUM `NotAllowedError`/`NotFoundError` -> actionable text. Raw exception text must NOT be shown.
- Blast radius: `C` (~5 sites), `tray-manager.js`. Low-medium (error classification must not misreport).
- Verify: deny mic in Windows Settings > Privacy > Microphone; unplug mic; point remote endpoint at a dead host.

### UX-05 [HIGH] Hotkey registration failure is logged only; tray still advertises the dead hotkey
- Symptom: another app owns Ctrl+Alt+Z (or an invalid `shortcut` string in `app-config.json`) -> tray says "Ready (Ctrl+Alt+Z)" forever, key does nothing. The classic "app is dead" report.
- Evidence: `M:822-823` `if (!ret) { log(...registration failed) }` — no UI. Electron docs (Context7): "When the accelerator is already taken by other applications, this call will silently fail" — the boolean return is the only signal. `tray-manager.js:68` bakes the label into the ready tooltip regardless. The shortcut is configurable only by hand-editing `app-config.json` (`M:~145`), no Settings control, and the welcome/empty-state strings hardcode "Ctrl+Alt+Z" (`WelcomeScreen.tsx:60`, `TranscriptionDisplay.tsx:68`). An invalid accelerator may throw inside the async `whenReady` handler (Assumed) and stall startup at 'starting' with only an `unhandledRejection` log.
- Confidence: Assumed (docs-verified for silent failure).
- Fix: on `!ret` set tray `error` with tooltip "Hotkey Ctrl+Alt+Z is in use by another app - click to change" and open the popup; wrap register in try/catch. Longer: a shortcut field in Settings with re-register + conflict message; read the configured label into the empty-state/welcome strings via IPC.
- Blast radius: `M:784-825`, `tray-manager.js`, small IPC for label. Medium for the Settings field; small for the tray message.
- Verify: register Ctrl+Alt+Z from another app (AutoHotkey) then launch.

### UX-06 [MEDIUM] Hotkey press during processing/start is silently dropped
- Symptom: user dictates back-to-back; the second press lands during the ~1 s processing (or 500 ms debounce) and nothing happens, so they talk into a mic that is not recording.
- Evidence: `C:~695` `Ignoring shortcut — busy` (console.log, silenced outside --diag); main debounce `M:~786-790` logs only.
- Confidence: Assumed. Fix: play a short "busy" tick or queue ONE pending start to fire when processing ends (best-in-class apps do not drop the second press). Small-medium; risk = double-start races (existing `isStartingRef` guard).
- Verify: press twice 300 ms apart and again right after stop.

### UX-07 [MEDIUM] Popup toggles wrongly from the tray icon (blur-hide then click-show) 
- Symptom: with popup open, clicking the tray icon closes then immediately re-opens it; it can only be closed by clicking elsewhere.
- Evidence: `M:480-485` blur -> `hide()`; `tray-manager.js:76` `click` -> `togglePopup()` which sees `!isVisible()` -> show (`M:550`). On Windows the taskbar mouse-down blurs the popup before the tray `click` (mouse-up) fires. Standard known tray-popup bug; remedy is recording a `lastHiddenAt` timestamp in blur and ignoring a toggle within ~200 ms.
- Confidence: Assumed (not run on Windows). Fix: 6-line timestamp guard in `M`. Blast: `M:480-552`. Verify on Windows.

### UX-08 [MEDIUM] Focus theft by popup/welcome windows
- Symptom: at 9:00 of a long dictation the popup is force-shown AND focused (`M:1036-1048` `popupWindow.show(); popupWindow.focus();`). After the recording ends the popup is still focused/visible (blur-hide only triggers on blur), so the user's next Ctrl+V goes to the popup, not their editor. Welcome window (`M:569`) is `alwaysOnTop` and `focus()`ed on every launch (`M:593-596`).
- Confidence: Assumed. Fix: use `showInactive()` for the countdown (Electron docs: "Shows the window but doesn't focus on it") and `hide()` it when countdown ends; for welcome drop `alwaysOnTop`. Small; risk: countdown popup would blur-hide logic — already guarded by `countdownActive`.
- Verify: dictate >9 min with another app focused (or lower the constants for the test).

### UX-09 [MEDIUM] Welcome window shows on EVERY launch until the checkbox is ticked; cannot be moved or closed except the button
- Evidence: `M:749` `let showWelcome = true;` only cleared when `dismissedVersion === currentVersion`, which is only written when the user ticks "Don't show this again" (`WelcomeScreen.tsx:~22-30`). Frameless, `alwaysOnTop`, no `draggable` region, no close X, no Esc handler. Marketing line "Industry-leading GPU transcription — under 1 second" (`WelcomeScreen.tsx:~110`). Version fallback hardcoded `'3.0.0'` (`welcome-main.tsx:27-29`, `WelcomeScreen.tsx:10`) while app is 3.1.0. Hardcoded "Ctrl+Alt, tap Z".
- Symptom: a daily driver puts a modal-looking always-on-top window in front of the user's work at every login. 
- Fix: show only on first run / version change (write `dismissedVersion` when "Get Started" is clicked, not only when the box is ticked); add Esc/close; drop the superlative claim or tie to measured data. Small; blast `M:749-757`, `WelcomeScreen.tsx`.
- Confidence: Assumed.

### UX-10 [MEDIUM] Settings: unvalidated endpoint, plaintext key, raw error strings
- Evidence: URL input accepts any text (`SettingsPanel.tsx:567-573`); autosaved after 700 ms (`:366-377`); `cloud:configure` returns `{success:true}` unconditionally (`engine-manager.js:749-752`); no scheme/URL check in `whisper-remote.js:83`. API key stored in plaintext JSON (`whisper-remote.js:97-102`, no `safeStorage`). Test Connection can surface raw `error.message` (e.g. "fetch failed") (`whisper-remote.js:157-165`; label fallback `engine-status-label.ts:393`).
- Symptom: typo in URL is saved silently; error shows jargon. Failures of `cloud:configure` are `console.warn` only (`:373`).
- Confidence: Assumed. Fix: validate `new URL()` + http(s) before save and show inline "Enter a full address starting with http://"; map `fetch failed`/`ENOTFOUND` to plain language; use `safeStorage` for the key. Small / medium for safeStorage.

### UX-11 [MEDIUM] Popup is 380x300 fixed with a settings panel that wants far more; type is 7-10 px
- Evidence: `M:451-460` `width: 380, height: 300, resizable: false`; no `setSize` anywhere. `SettingsPanel` `max-h-[400px]` (`:559`) inside a ~240 px usable region, so opening Settings = scroll inside scroll. Font sizes `text-[7px]`, `text-[8px]`, `text-[9px]` throughout (`SettingsPanel.tsx:106,113,118,632...`; `PopupApp.tsx:222`). `select-none` on the root (`PopupApp.tsx:172`) prevents selecting part of a transcript; the only way to copy is click-everything.
- Symptom: unreadable on 100 % DPI, jargon-dense, cramped. Fix: grow window to ~520 px when Settings opens (`setSize`), minimum 11 px text, `select-text` on the transcript. Small-medium; blast `PopupApp.tsx`, `SettingsPanel.tsx`, `M` (IPC for resize).
- Confidence: Assumed.

### UX-12 [MEDIUM] No way to change/disable sounds; sounds are quiet and device-dependent
- Evidence: `start-sound.ts` gain 0.07; `completion-sound.ts` gain 0.08 (`setValueAtTime(0.08,…)`); no setting. Users with speakers off/another default output device get no cue, and with the tray icon in overflow (Win11 default) get no cue at all. Each cue creates a new `AudioContext` (closed on end) so overlapping plays do not leak, but start chirp + warning at 540 s are separate contexts (no stacking bug found — refuted).
- Fix: Settings toggle + volume; fall back to tray flash. Small.

### UX-13 [MEDIUM] No auto-paste, clipboard is clobbered, history is one item in RAM
- Evidence: result path is `copyToClipboard` only (`C:~573`, `M:909-925` `clipboard.writeText`); grep for paste/SendInput/robot/keyboard in `app/` = no hits. Previous clipboard content is overwritten with no restore. `lastTranscription` is a single string in memory (`engine-manager.js:62,483`), lost on restart; popup shows one item. `popup:copy-and-close` handler (`M:1011`) is preload-exposed but unused by the UI (dead) and writes unverified.
- Symptom: every dictation = manual Ctrl+V; copying something else loses the dictation; no recall of the last N. The welcome screen is honest ("Text auto-copied to clipboard") so this is a gap, not a lie.
- Fix tiers: (S) keep last 20 results in `userData` JSON + list in popup; (M) optional auto-paste: save clipboard, write, `SendInput` Ctrl+V (needs a native helper or a PowerShell/`SendKeys` shim — Electron has no built-in keystroke injection; flag as a constraint), restore clipboard after ~300 ms; (M) paste-target-lost handling = leave text on clipboard + tooltip. Auto-paste is the single largest "ease of use" gap vs Wispr Flow/superwhisper.
- Confidence: Verified by grep (absence). Risk: AV/SmartScreen for key injection; clipboard managers capturing the transient.

### UX-14 [MEDIUM] Shipped Debug button and dead variants
- Evidence: production status bar has a "Debug" button (`PopupApp.tsx:220-225`) that opens detached DevTools on the capture window (`M:1062-1068`); `warning-sound.ts` ships six unused variants (V1-V5) plus V6 default (`:236-237`); a browser-simulation countdown effect runs only when not Electron (`PopupApp.tsx:131-147`); `popup:copy-and-close` unused. Test pages `test-audio-capture.html`/`test-webgpu.html` are NOT in the vite inputs (`vite.config.ts:42-45`) — refuted as shipped.
- Symptom: a consumer-facing "Debug" button that opens developer tools; unprofessional. Fix: hide behind `--diag`/long-press, delete variants. Trivial.

### UX-15 [LOW] Countdown shows "0:00" first, ends at "0:10"
- Evidence: `PopupApp.tsx:29-30` `remaining % 60` with `remaining = 600-540 = 60` -> "0:00" for the first second, then 0:59…; auto-stop fires at 590 s (`C:30`) so the display stops at "0:10" (`PopupApp.tsx:57` "Recording will auto-stop!"). Confidence Verified by arithmetic. Fix: `Math.floor(remaining/60)` minutes: `${m}:${ss}` and count to the true auto-stop. Trivial.

### UX-16 [LOW] Naming inconsistency in model list
- Evidence: "Hosted — Fastest" group contains cards named "English"/"Multilingual" (`SettingsPanel.tsx:26-27,633`), local group has "English GPU" and "English CPU" (`:31,37`). "English" (hosted) vs "English GPU" (on-device) is easy to confuse in a product whose pitch is local-first; "WebGPU: Not available — CPU fallback" (`:662`) is jargon; quality/speed numbers (99 %, <300 ms, 80 %) are hardcoded claims, not measured (`:26-37`). Hosted listed FIRST contradicts local-first positioning.
- Fix: rename ("Server (your endpoint) — English" / "This PC (GPU)" / "This PC (CPU)"), local group first, drop invented percentages or label "approx.". Small.

### UX-17 [LOW] Accessibility basics
- Evidence: no `aria-label` on the icon-only close button (`PopupApp.tsx:184-192`), no Escape-to-close anywhere (grep for `keydown|Escape` in renderer = none), model cards are `<button>` (good) but status dots are colour-only (green/orange/red) with the label sometimes missing; no focus-visible styles on popup buttons; popup text contrast `text-[9px] text-muted-foreground` (grey 55.6 % on white). No dark theme: `globals.css` `:root` has light values only although `.claude/rules/react.md` says "Dark theme default" — bright white popup at night.
- Fix: aria-label, Esc handler (`hidePopup`), min size, add `prefers-color-scheme` variables. Small.

### UX-18 [LOW] No start-at-login, no update path, portable-only packaging
- Evidence: `package.json` build target is `portable` only; no `setLoginItemSettings`, no autoUpdater, no `setAppUserModelId` (grep = none). Electron docs (Context7): `app.setLoginItemSettings` supports Windows `openAtLogin` and `path`/`args`; for a portable exe `process.execPath` points at the unpacked temp copy, so the real exe path must be taken from `process.env.PORTABLE_EXECUTABLE_FILE` (electron-builder behaviour — **unverified this session**).
- Symptom: a daily-driver tray tool the user must relaunch after every reboot; updates = manual download from GitHub. Welcome re-shows each version but nothing tells the user a new version exists.
- Fix: S = Settings checkbox "Start with Windows" (using `PORTABLE_EXECUTABLE_FILE`); S = "Check for update" menu item that hits the GitHub Releases API and opens the page (no telemetry beyond a normal HTTPS GET, user-initiated); L = NSIS target + electron-updater.

### UX-19 [LOW] Tray menu is minimal
- Evidence: `tray-manager.js:86-99` — only "Show Transcription" and "Quit". No Settings, no Start-at-login, no "Copy last", no status line, no "Open log folder". Quit mid-recording/processing discards silently. Fix: add disabled status line item ("Ready" / "Loading GPU model… 40%") and "Copy last transcription". Small.

### Refuted / dropped on re-read
- "Popup flashes white before ready": popup is `show:false` and shown on `ready-to-show` (`M:536-540`) — OK. Welcome also (`M:593`). Dropped.
- "Sounds stack": each cue owns and closes its own AudioContext; start/done never overlap in normal flow. Dropped (only the volume/disable gap remains, UX-12).
- "Test pages shipped": not in vite inputs. Dropped.
- Multi-monitor/DPI positioning: `getDisplayNearestPoint` on tray bounds + workArea clamp (`M:497-525`) is correct in principle; weak spot is tray `getBounds()` when the icon lives in the overflow flyout (returns the chevron/overflow position or zeros on Win11 — Assumed, unverified) so popup may land at an odd place; low confidence, not listed as a finding. Needs Windows eyes.

---------------------------------------------------------------------------------------------------

## 3. PERCEIVED SPEED

### Double-click -> can dictate
1. **Portable exe self-extraction**: electron-builder `portable` unpacks to a temp dir on each launch before any Electron code runs; there is no splash (`package.json` build.win has no `splashImage`; electron-builder portable supports one — Assumed, unverified). Silence for N seconds on every cold start; antivirus scanning makes it worse. Cheap fix: portable `splashImage` (S) or an NSIS installed build (M) which launches in ~1 s.
2. **Tray icon only appears after `whenReady`** (`M:~740`); if icon is in overflow the user sees nothing at all. Cheap fix: show the welcome/first-run only once and a 1.5 s non-focus "MVP-Echo is starting…" toast via `showInactive` from the earliest point (needs a tiny popup window pre-created) (M).
3. **Engine init then model load (~20 s warm, ~90 s cold)**: tray orange then BLUE "Ready" during loading (UX-01). Fix = UX-01. Also a "Ready" notification: when status flips to ready after a load, play the start chirp once or flash tray green so the user knows it is now safe to dictate (S).
4. **First tray click creates the popup window lazily** (`M:530-541`): load of a full React renderer, ~0.3-1 s with no feedback. Cheap fix: create the popup hidden right after engine ready (costs one idle renderer) (S).
5. **First recording of a session**: mic warm-up dead window handled by the chirp (good). Pressing the hotkey gives red tray immediately but no sound until live — fine when audible.

### Key-up -> text in target
1. Stop press -> tray orange immediately (good) -> transcribe (~1 s typical, 100x claim per BRIDGE) -> clipboard write (verify read-back, one 60 ms retry) -> ding. No feedback that the stop press was received other than the icon (invisible in overflow). Cheap fix: a short "stop" tick on the stop press (S).
2. **User must then Ctrl+V.** No text is shown anywhere unless they open the popup. Best-in-class tools paste for you. Cheap interim fix: after a verified copy, show a small non-focus toast with the first ~80 chars for 2 s (M) — also gives visible confirmation and a place for "no speech heard" (UX-03).
3. **Processing > a few seconds on slower GPUs** (BRIDGE: 2-min dictation ~9.5 s on the XPS): the only feedback is a static orange icon. Cheap fix: tray tooltip "Transcribing… (12 s of audio)" and a pulsing/animated overlay (S-M).
4. **60 s safety timeout** discards the job silently (`C:519-524`). Fix: warning sound + tooltip "Transcription took too long and was cancelled".
5. Stale-run drop (`isStale()` returns silently, `C:~548`) — same silent-loss class; low frequency.

---------------------------------------------------------------------------------------------------

## 4. GAP TABLE vs BEST-IN-CLASS

Competitor facts come from a single web search this session (sources below); items marked (u) were NOT verified.

| Feature | Who has it | Do we have it | Effort | Value | Risk |
|---|---|---|---|---|---|
| Visible recording indicator / floating overlay (level meter) | Wispr Flow (floating bar while holding key), whisper-local OSS clone (level pill) | No — tray icon only (invisible if in overflow); `C` has no overlay | M | HIGH | Low (frameless, `focusable:false`, click-through, `showInactive`) |
| Auto-paste at cursor | Wispr Flow, superwhisper, whisper-local | No — clipboard only (`M:909`) | M | HIGH | Medium (key injection needs native helper/AV; clipboard save/restore; focus-lost) |
| Push-to-talk (hold) in addition to toggle | Wispr Flow, superwhisper | No — toggle only (`M:784`); needs low-level key hook (Electron `globalShortcut` has no key-up) | L | HIGH | Medium (native hook module breaks "no native modules" posture) |
| Clear error/empty/blocked messaging (toast/tooltip with reason) | all (polished apps) | Partial — states exist but console-only (UX-01..04) | S | HIGH | Low |
| Start at login | all desktop apps | No (UX-18) | S | HIGH | Low (portable path caveat) |
| Configurable hotkey + conflict report | superwhisper (custom shortcuts), Wispr Flow (settings) | Hand-edit JSON only; failure silent (UX-05) | S-M | HIGH | Low |
| Dictation history (last N) | Wispr Flow ("paste last transcript" shortcut), superwhisper | One item in RAM (`engine-manager.js:62`) | S | MED | Low (store locally; privacy note — it is plaintext on disk; make it opt-out/clearable) |
| Update path | all | None | S (check-and-link) / L (auto) | MED | Low |
| Streaming partial text while speaking | Windows Voice Typing (u), Dragon (u) | No — batch after stop; fits parakeet poorly | L | LOW-MED | High (new pipeline) |
| Custom vocabulary / modes / post-processing | superwhisper (modes, prompts), Wispr Flow | No | M-L | MED | Medium (parakeet has no prompt biasing; would be text-replace dictionary only) |
| Sound/volume settings | most | No (UX-12) | S | MED | Low |

### Top 8 by value/effort
1. Specific, audible, visible error/empty/blocked feedback (UX-01..04, UX-06) — S, HIGH.
2. Hotkey conflict reporting + Settings field (UX-05) — S-M, HIGH.
3. Start with Windows (UX-18) — S, HIGH.
4. Welcome only once / not alwaysOnTop (UX-09) — S, MED-HIGH annoyance removal.
5. Recording/result overlay toast (non-focus, click-through) — M, HIGH (answers "is it recording / did it work / what did it hear" without the tray).
6. Auto-paste with clipboard restore — M, HIGH (largest ease-of-use jump; most risk).
7. Last-N history list — S, MED.
8. Update check (link-out) — S, MED. (Push-to-talk is HIGH value but L effort and conflicts with no-native-modules; rank 9.)

Constraints respected: all fixes are local, no telemetry (update check is a user-initiated GET to GitHub only), no cloud requirement, raw PCM audio untouched.

### Sources / verification notes
- Wispr Flow hold-to-talk + floating bar + hands-free double-tap; cloud only: https://sidsaladi.substack.com/p/wispr-flow-101-the-complete-guide , https://get-whisper.com/blog/whisper-vs-superwhisper-vs-wispr-flow
- superwhisper "Hold, speak, release", auto-paste, local Whisper, custom shortcuts, modes: https://superwhisper.com/
- OSS reference (push-to-talk or toggle, double-tap lock, level pill, paste via Ctrl+V or typing injection): https://pypi.org/project/whisper-local/
- Electron docs via Context7 (`/electron/electron`): `globalShortcut.register` silently fails when taken; `win.showInactive()`; `tray.getBounds()` Windows; `app.setLoginItemSettings` Windows `path`/`args`.
- NOT verified: MacWhisper dictation features (it is mainly file transcription per the same search); Windows Voice Typing (Win+H) behaviour — search returned nothing; Dragon/Talon; latency numbers key-up->text for any competitor; electron-builder portable `splashImage`/`PORTABLE_EXECUTABLE_FILE` details; Windows-11 tray click/blur ordering and overflow `getBounds()` behaviour (needs a Windows run).
