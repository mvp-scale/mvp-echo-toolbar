# H1 Resource Inventory (app/ only, read-only scan)

Scope: `app/` (main, preload, renderer, stt). Paths relative to project folder `mvp-echo-toolbar/`.
"NONE FOUND" = no matching release/cleanup/handler located by grep plus targeted reads.
Line numbers verified by grep output and sed reads. Not every line was opened; rows marked (grep) were confirmed by grep only.

## 1. Timers (setTimeout / setInterval)

| file:line | what | cleared at |
|---|---|---|
| app/stt/adapters/remote-adapter.js:169 | abort timeout, /v1/models probe (10s) | clearTimeout 177, 198 |
| app/stt/adapters/remote-adapter.js:229 | abort timeout, /health probe (10s) | clearTimeout 240, 248 |
| app/stt/adapters/remote-adapter.js:458 | retry backoff sleep (delay) | self-resolving (no handle) |
| app/stt/adapters/remote-adapter.js:473 | retry backoff sleep (delay) | self-resolving |
| app/stt/whisper-remote.js:60 | retry backoff sleep | self-resolving |
| app/stt/whisper-remote.js:70 | retry backoff sleep | self-resolving |
| app/stt/whisper-remote.js:119 | abort timeout, health probe (10s) | clearTimeout 128, 152 |
| app/renderer/app/audio/AudioCapture.ts:477 | idle-release timer (idleReleaseMs) | clearTimeout 458, 474, 486, 514, 718 (also released in releaseMicStream 457) |
| AudioCapture.ts:561 | captureReadyTimer | clearTimeout 604, 638, 717 |
| app/renderer/app/CaptureApp.tsx:447 | setInterval 1s countdown (countdownIntervalRef) | clearInterval 436, 818, 828 (cleanup 817-819; beforeunload 827) |
| CaptureApp.tsx:519 | safetyTimeout 60s | clearTimeout 658 (finally) |
| CaptureApp.tsx:776 | startWatchdog 25s | clearTimeout 794 (finally) |
| app/renderer/app/components/SettingsPanel.tsx:290 | setTimeout 6000 fetchModels | NONE FOUND (fire-once, not stored) |
| SettingsPanel.tsx:371 | setTimeout (timer) | clearTimeout 376 (effect cleanup) |
| SettingsPanel.tsx:492 | setTimeout(completeSwitch, delay) | NONE FOUND (fire-once, not stored; no-IPC path) |
| SettingsPanel.tsx:517 | setInterval 2s WebGPU model-status poll (pollRef) | clearInterval 448, 514, 522, 532; unmount cleanup 180 |
| app/renderer/app/components/TranscriptionDisplay.tsx:26 | setTimeout 1500 copy-flash reset | NONE FOUND (fire-once, not stored; no unmount guard) |
| app/renderer/app/PopupApp.tsx:138 | setInterval 1s (browser-only simulation) | clearInterval 146 (effect cleanup) |
| app/renderer/app/webgpu/inference-orchestrator.ts:348 | silence/stall timeout (rearmed) in sendMessage | clearTimeout 347, 370 (cleanup 369) |
| app/renderer/app/CaptureApp.tsx:339 | await sleep 250 | self-resolving |
| app/renderer/app/tray-flash.ts:29-43 | injectable setTimeout/clearTimeout seam | see callers; default = globals |
| app/main/main-simple.js:287 | waitForFirstLoad timeout 15s | clearTimeout 274 (finish) |
| app/main/main-simple.js:817 | setTimeout 500 shortcutActive reset | NONE FOUND (fire-once, not stored) |
| app/main/main-simple.js:919 | clipboard retry backoff 60ms | self-resolving |
| app/main/tray-manager.js:134 | doneTimeout 3s (done -> ready) | clearTimeout 109 (setState), 150 (destroy) |
| app/main/main-simple.js:__ (startup, none others) | no setInterval anywhere in app/main, app/stt, app/preload | n/a |

Flagged: no setInterval in main/stt/preload. Renderer intervals are all cleared in cleanup paths above. Fire-once setTimeouts with no stored handle (SettingsPanel:290, :492; TranscriptionDisplay:26; main-simple:817) are not cancellable, but are bounded.

## 2. Event listeners and subscriptions

### 2a. Node / Electron main
| file:line | what | release |
|---|---|---|
| app/main/main-simple.js:95 | process.on('uncaughtException') -> log only | NONE (process-lifetime, intended) |
| app/main/main-simple.js:98 | process.on('unhandledRejection') -> log only | NONE (process-lifetime) |
| app/main/main-simple.js:183 | app.on('second-instance') | NONE (process-lifetime) |
| app/main/main-simple.js:292 | win.webContents.on('did-finish-load', onLoad) | removeListener 275 (finish) |
| app/main/main-simple.js:293 | win.webContents.on('did-fail-load', onFail) | removeListener 276 (finish) |
| app/main/main-simple.js:327 | webContents.on('will-navigate') per window (lockNavigation) | window-lifetime; NONE FOUND (window destroyed with it) |
| app/main/main-simple.js:354 | webContents.on('console-message') (forwardConsole) | window-lifetime; NONE FOUND |
| app/main/main-simple.js:408 | hiddenWindow.on('closed') -> null | n/a (self-clearing) |
| app/main/main-simple.js:416 | hiddenWindow.webContents.on('did-finish-load') | window-lifetime; NONE FOUND |
| app/main/main-simple.js:424 | hiddenWindow.webContents.on('render-process-gone') | window-lifetime; present |
| app/main/main-simple.js:480 | popupWindow.on('blur') | window-lifetime; NONE FOUND |
| app/main/main-simple.js:487 | popupWindow.on('closed') -> null | n/a |
| app/main/main-simple.js:598 | welcomeWindow.on('closed') | n/a |
| app/main/main-simple.js:873 | app.on('window-all-closed') no-op | n/a |
| app/main/main-simple.js:877 | app.on('will-quit') -> unregisterAll, flushSync | n/a |
| app/main/main-simple.js:883 | app.on('before-quit') -> trayManager.destroy, modelServer.close | n/a |
| app/main/main-simple.js:~790-820 | globalShortcut.register callback (shortcut) | globalShortcut.unregisterAll at 878 |
| app/main/tray-manager.js:76 | tray.on('click') | Tray destroyed in destroy() (tray-manager 152) |
| app/main/model-server.js:191 | stream.on('error') -> res.destroy | per-request; stream closes with res |
| app/main/model-server.js:192 | res.on('close') -> stream.destroy | per-request (self-cleaning) |
| app/main/model-server.js:210 | server.on('clientError') -> socket.destroy | server-lifetime; closed in close() 233-237 |
| app/main/model-server.js:224 | server.once('error') via removeListener | removed 224 on success; NOT removed if listen fails (onError sets starting=null, listener is once) |

### 2b. ipcMain (main side)
All ipcMain.handle registrations are one-shot per process (no removal needed). Registrations: see IPC table, section 7.
ipcMain.on: NONE FOUND in app/.

### 2c. Child-process and worker listeners
| file:line | what | release |
|---|---|---|
| app/stt/engine-manager.js:978 | child.stderr.on('data') (ffmpeg) | ends with child close |
| engine-manager.js:980 | child.on('error') (ffmpeg) | reject; no removal needed |
| engine-manager.js:984 | child.on('close') (ffmpeg) | settles promise |
| app/stt/adapters/local-sidecar-adapter.js:104 | child.stdout.on('data') | ends with close |
| local-sidecar-adapter.js:105 | child.stderr.on('data') | ends with close |
| local-sidecar-adapter.js:107 | child.on('error') | settles |
| local-sidecar-adapter.js:111 | child.on('close') | settles |

### 2d. Renderer (React effects and DOM)
| file:line | what | cleanup |
|---|---|---|
| app/renderer/app/CaptureApp.tsx:273 | ipc.on('engine:state') | removeListener 308 in effect return (effect deps [initWebGpuOrchestrator], 311) - present |
| CaptureApp.tsx:316-318 | api.onWebgpuInitOrchestrator | unsub returned; check effect return (not opened, grep-only) |
| CaptureApp.tsx:326 | api.onReplayAudio (optional) | unsubReplay (grep-only) |
| CaptureApp.tsx:361 | api.onWebgpuDisposeOrchestrator | unsubDispose (grep-only) |
| CaptureApp.tsx:429 | navigator.mediaDevices.addEventListener('devicechange') | removeEventListener 811 (effect at 822 cleanup) - present |
| CaptureApp.tsx:685 | api.onGlobalShortcutToggle | unsubscribe called at 814-816 - present (same effect) |
| CaptureApp.tsx:832 | window.addEventListener('beforeunload') | removeEventListener 833 - present |
| PopupApp.tsx:83 | ipc.on('engine:state') | removeListener 85 in effect return - present |
| PopupApp.tsx:100 | api.onTranscriptionUpdated | unsubscribe 104-108 - present |
| PopupApp.tsx:116 | api.onCountdownUpdate | unsubscribe 124-128 - present |
| app/renderer/app/webgpu/inference-orchestrator.ts:172 | created.addEventListener('message') (persistent, per worker) | NONE FOUND (not removed on terminate; worker object dropped) |
| inference-orchestrator.ts:188 | created.addEventListener('error') (per worker) | NONE FOUND (same) |
| inference-orchestrator.ts:201 | created.addEventListener('messageerror') (per worker) | NONE FOUND (same) |
| inference-orchestrator.ts:382 | worker.addEventListener('message', handler) per sendMessage | worker.removeEventListener 373 in cleanup - present |
| app/renderer/app/audio/AudioCapture.ts:409 | navigator.mediaDevices.addEventListener('devicechange') (anonymous, registered once per instance via flag 406-407) | NONE FOUND (anonymous arrow, never removed; flag prevents re-add) |
| app/renderer/app/audio/AudioCapture.ts:195-200 | mediaRecorder.ondataavailable / onerror (property handlers) | mediaRecorder set undefined in cleanup 756; handlers not nulled |
| AudioCapture.ts:~105 | AudioWorklet processor code (string) | n/a |
| app/renderer/app/components/SettingsPanel.tsx:180 | effect unmount -> clearInterval (poll) | present |
| app/preload/preload.js:27 | ipcRenderer.on('global-shortcut-toggle') | removeAllListeners 26, 28 (returned fn) - present |
| preload.js:37 | ipcRenderer.on('countdown-update') | removeAllListeners 36, 38 - present |
| preload.js:47 | ipcRenderer.on('transcription-updated') | removeAllListeners 46, 48 - present |
| preload.js:76 | ipcRenderer.on('webgpu:init-orchestrator') | removeAllListeners 75, 77 - present |
| preload.js:83 | ipcRenderer.on('diag:replay-audio') | removeAllListeners 82, 84 - present |
| preload.js:90 | ipcRenderer.on('webgpu:dispose-orchestrator') | removeAllListeners 89, 91 - present |
| preload.js:120 | ipcRenderer.on(channel, cb) (generic) | removeListener 123 - present (note: generic on() via electron.ipcRenderer, see section 7 flags) |
| app/renderer/app/tray-flash.ts / CaptureApp.tsx:832 | beforeunload handler | removeEventListener 833 - present |

Flag: preload.js:26 and :36/:46/:75/:82/:89 call removeAllListeners(channel) which removes ALL listeners on that channel, not just this one (any second subscriber is silently dropped). Not a leak, but a correctness hazard.

## 3. Child processes

| file:line | spawn | kill | error handler | exit/close handler | timeout |
|---|---|---|---|---|---|
| app/stt/engine-manager.js:972 | spawn(ffmpegPath, args, {windowsHide, timeout:30000}) — WAV conversion | NONE FOUND (no .kill() anywhere in app/) | yes 980 (reject) | 'close' 984 | 30000ms via spawn option (Node kills on timeout) |
| app/stt/adapters/local-sidecar-adapter.js:95 | spawn(binaryPath, args, {env, cwd, windowsHide, timeout:120000}) — sherpa-onnx sidecar | NONE FOUND | yes 107 | 'close' 111 | 120000ms via spawn option |
| app/main/model-*.js | none | | | | |
| app/stt/engine-manager.js:23 | require child_process.spawn only | | | | |

Flags:
- Children are not killed on app quit (before-quit 883 / will-quit 877 do not touch children); reliance is on the spawn timeout option only.
- No 'exit' listener (only 'close'); 'close' fires after stdio closes, so a hung grandchild holding stdio could delay settlement beyond the timeout (not verified).
- No exec/execFile/fork usage found in app/.

## 4. Network

| file:line | call | timeout / AbortController | server closed on quit |
|---|---|---|---|
| app/stt/adapters/remote-adapter.js:86 | fs.readFileSync (not network) | n/a | n/a |
| app/stt/adapters/remote-adapter.js:108 | request with timeout:120000 (a fetch/http wrapper option, grep-only) | timeout option 108 | n/a |
| remote-adapter.js:168-177 | fetch `${baseUrl}/v1/models` | AbortController + setTimeout 10s; clearTimeout 177 | n/a |
| remote-adapter.js:172 | fetch (same) | as above | n/a |
| remote-adapter.js:198-200 | timeout handled, returns 'Connection timeout' | n/a | n/a |
| remote-adapter.js:228-248 | fetch `${baseUrl}/health` | AbortController 10s; clearTimeout 240, 248 | n/a |
| remote-adapter.js:257 | fetch `${baseUrl}/v1/models` | NONE FOUND (no controller/timeout visible in grep at this call) | n/a |
| remote-adapter.js:318 | timeout: 60000 (switch model, option) | 60000 option | n/a |
| remote-adapter.js:358 | fetch `${baseUrl}/v1/models` | NONE FOUND (no abort/timeout located) | n/a |
| remote-adapter.js:450 | fetch(url, options) inside fetchWithRetry | depends on options.signal (not verified); retries on network errors at 458-473 | n/a |
| app/stt/whisper-remote.js:54 | fetch(url, options) in fetchWithRetry | depends on options (not verified) | n/a |
| whisper-remote.js:118-128 | fetch healthUrl | AbortController 10s; clearTimeout 128, 152 | n/a |
| whisper-remote.js:132 | fetch `${baseUrl}/v1/models` | NONE FOUND (not located) | n/a |
| whisper-remote.js:212 | request timeout:120000 (option) | 120000 option | n/a |
| app/main/model-downloader.js:~140-144 | fetchImpl(url, {headers: Range}) — parallel range downloads | NONE FOUND (no AbortController or timeout in file) | n/a |
| model-downloader.js:~255 | fetchImpl range requests | NONE FOUND | n/a |
| app/main/model-server.js:207 | http.createServer(createHandler) — loopback 127.0.0.1, ephemeral port | n/a | close() at 233-237 (called from before-quit main-simple 888, fire-and-forget `.catch`); not awaited |
| app/main/model-server.js:223 | server.listen(0, host) | n/a | see above |

Flags:
- model-downloader has no timeout/abort; a stalled HTTP response is unbounded (only the stall detector in the renderer, inference-orchestrator 345-352, covers progress, and that is not on the main-side download path).
- Server close is fire-and-forget at quit; close() waits for open sockets (server.close callback) — half-open sockets are destroyed only by clientError, not by an explicit destroy-all (grep: no server.closeAllConnections).
- Renderer side (electron Chromium) net.fetch used in main-simple.js:611 comment only; no renderer-side fetch of remote endpoints found except via main.

## 5. Workers, GPU and audio objects

| file:line | object | release | 
|---|---|---|
| app/renderer/app/webgpu/inference-orchestrator.ts:95 | new Worker(inference-worker.ts) (module worker) | worker.terminate() at 307 in dispose; pending settled first (299-303); worker set null 308 |
| inference-orchestrator.ts:166 | createWorker() stored in this.worker | same as above; only dispose path terminates (no terminate on init failure path found) |
| app/renderer/app/audio/AudioCapture.ts:165 | getUserMedia({audio:true}) -> this.stream | track.stop() in cleanup 745-748 |
| AudioCapture.ts:175 | new MediaRecorder(this.stream) | NONE FOUND (cleanup sets mediaRecorder undefined at 756 without stop()); stopRecording stops at 253 |
| AudioCapture.ts:180 | new AudioContext() (this.audioContext) | close() at 752 in cleanup (guarded) |
| AudioCapture.ts:287 | URL.createObjectURL(Blob worklet code) | revokeObjectURL 289 immediately after addModule (ok) |
| AudioCapture.ts:278-280 | new AudioContext({sampleRate}) (rawContext) | rawContext.close() at 492 (teardownRawEngine) and 770 (cleanup) |
| AudioCapture.ts:288 | ctx.audioWorklet.addModule(url) | module persists in context; released with context close |
| AudioCapture.ts:346 | getUserMedia({audio:{...}}) -> this.rawStream | tracks stop at 339, 462, 491, 769 |
| AudioCapture.ts:537 | new AudioWorkletNode -> rawWorklet | disconnect + onmessage=null at 487, 765 (rawWorklet disconnect in cleanup) |
| AudioCapture.ts:~292 | keepAliveNode (ConstantSourceNode) | stop/disconnect at 489, 767 |
| AudioCapture.ts:681 | new OfflineAudioContext (resample) | no close needed; NONE FOUND (not closed; GC) |
| AudioCapture.ts:724 | cancelAnimationFrame(animationId) | done in cleanup (723-726) |
| AudioCapture.ts:~190 | sourceNode = createMediaStreamSource | disconnect at 740 |
| AudioCapture.ts:409 | devicechange listener | NONE FOUND (never removed) |
| app/renderer/app/audio/completion-sound.ts:7 | new AudioContext (one-shot ding) | audioContext.close() via oscillator.onended 26 |
| app/renderer/app/audio/start-sound.ts:11 | new AudioContext (one-shot) | close via onended 33 |
| app/renderer/app/audio/warning-sound.ts:9,43,68,94,122,147,173,201 | new AudioContext per sound (8 functions) | close via onended at 34, 58, 84, 112, 138, 164, 191, 230 (only for oscillators; if a sound's last onended never fires, the context leaks) |
| app/renderer/app/webgpu/model-cache.ts:62-69 | IndexedDB openParakeetDb; db.close() | close at 69 (clearParakeetStore); other open paths not checked |
| app/main/main-simple.js:~420 | hiddenWindow (BrowserWindow, never shown) | destroy() at 433, 991 on recreate; before-quit doesn't destroy hidden window explicitly |
| app/main/tray-manager.js:72 | new Tray(icon) | tray destroy at 152-153 |
| app/stt/adapters/webgpu-bridge-adapter.js:276 | hidden.webContents.executeJavaScript(GPU_PROBE_SOURCE) | no timeout found; promise can hang if renderer hangs (see section 8) |

## 6. Files, temp files, sync fs

| file:line | operation | release | context |
|---|---|---|---|
| app/main/logger.js:5 | log path in os.tmpdir() | n/a | |
| app/main/logger.js:44 | fs.readFileSync(logPath) (trim log) | n/a | startup? (called from clearLog/flushSync) — see logger |
| app/main/logger.js:46,49 | fs.writeFileSync(logPath) | n/a | startup + flushSync at quit (main-simple 880) |
| app/main/logger.js:109 | fs.writeFileSync('') | n/a | startup (clearLog at main-simple 105) |
| app/main/main-simple.js:110-113 | readdirSync(tmpDir) + unlinkSync orphan audio (mvp-echo-audio-*.webm) | self | STARTUP (module load, line ~105-116) |
| app/main/main-simple.js:127 | writeFileSync(diagPath) | n/a | STARTUP when DIAG_ENABLED |
| app/main/main-simple.js:142, 155 | readFileSync configPath / writeFileSync defaults | n/a | STARTUP (config load) |
| app/main/main-simple.js:307 | readFileSync(filePath) WAV replay | n/a | on demand (replay, second-instance) |
| app/main/main-simple.js:752 | readFileSync(welcomeCfgPath) | n/a | hot-ish (welcome window create) |
| app/main/main-simple.js:953,961 | readdirSync(diagAudioDir) + unlinkSync stale.full | n/a | on diag save (hot path when diag enabled) |
| app/main/main-simple.js:1078, 1091, 1115 | readFileSync/writeFileSync welcome and app config | n/a | IPC handlers (hot path: app-config:set on each mic-mode change) |
| app/main/model-downloader.js:152,156 | handle.close() (partial file handle) | closed on both error and success paths (152 on catch, 156 on success) | |
| model-downloader.js:263,267 | handle.close() (second download path) | same | |
| model-downloader.js:153, 160 | fs.rmSync(partPath) on error | n/a | |
| app/stt/engine-manager.js:238 | readFileSync(state) | n/a | startup load |
| engine-manager.js:248 | writeFileSync(target, state) | n/a | on every state change (hot-ish) |
| engine-manager.js:443,461 | os.tmpdir() audio temp (webm) | | |
| engine-manager.js:453 | fs.writeFileSync(webmPath, audioBuffer) | unlink 908 (orphan sweep) / 926 (per-file) | per transcription (hot path, sync write of audio) |
| engine-manager.js:897-908 | readdirSync(tmpDir) + unlinkSync orphan sweep | self | |
| engine-manager.js:926 | fs.unlinkSync(filePath) | self | cleanup after transcription |
| engine-manager.js:972 | spawn ffmpeg writes wavPath | wavPath cleanup not verified | per transcription |
| app/stt/adapters/local-sidecar-adapter.js:24 | readFileSync(configPath) | n/a | startup/probe |
| local-sidecar-adapter.js:34 | writeFileSync(configPath) | n/a | config save |
| app/stt/adapters/webgpu-bridge-adapter.js:99, 109 | readFileSync / writeFileSync configPath | n/a | startup / save |
| app/stt/adapters/remote-adapter.js:86 | readFileSync(audioFilePath) (whole audio into memory) | n/a | per transcription (hot path, sync) |
| remote-adapter.js:487, 511 | readFileSync / writeFileSync configPath | n/a | |
| app/stt/whisper-remote.js:81, 102, 177 | readFileSync configPath / writeFileSync / readFileSync(audioFilePath) | n/a | per transcription (177, hot, sync) |

Sync calls in main process on hot paths: engine-manager.js:453 (writeFileSync audio), remote-adapter.js:86 and whisper-remote.js:177 (readFileSync audio), main-simple.js:1091/1115 (config writes per IPC), engine-manager.js:248 (state write per change). Startup sync: main-simple.js:105-155, 110-113, 127, logger.js:109.

## 7. IPC contract

Columns: channel | registered in main | exposed in preload | used in renderer | flag.
"Preload allowlist" = `electron.ipcRenderer.invoke` validChannels (preload.js:99-108). "direct" = exposed on electronAPI via ipcRenderer.invoke/on.

| channel | main registration | preload | renderer use | flag |
|---|---|---|---|---|
| start-recording | main-simple.js:895 | preload.js:14 (direct) | CaptureApp.tsx:732 | ok |
| stop-recording | main-simple.js:900 | preload.js:15 (direct) | CaptureApp.tsx:506 | ok |
| processAudio | engine-manager.js:805 | preload.js:16 (direct) | CaptureApp.tsx:622 | ok |
| copy-to-clipboard | main-simple.js:909 | preload.js:19 (direct) | CaptureApp.tsx:577, 633 | ok |
| tray:update-state | main-simple.js:1005 | preload.js:22 (direct) | CaptureApp.tsx:424, 489, 505, 598, 603, 643, 646, 731 | ok |
| global-shortcut-toggle (main->renderer send) | sent main-simple.js:814 | preload.js:27 (on) | CaptureApp.tsx:685 | ok |
| countdown:update | main-simple.js:1031 | preload.js:32 (direct) | CaptureApp.tsx:441, 465 | ok |
| countdown-update (main->popup send) | sent main-simple.js:1051 | preload.js:37 (on) | PopupApp.tsx:116 | ok |
| get-last-transcription | main-simple / engine-manager.js:812 | preload.js:42 (direct) | PopupApp.tsx (getLastTranscription, mount effect 93) | ok |
| transcription-updated (send) | sent engine-manager.js:880, main-simple.js:548 | preload.js:47 (on) | PopupApp.tsx:100 | ok |
| popup:copy-and-close | main-simple.js:1011 | preload.js:52 (copyAndClose) | NONE FOUND | FLAG: registered+exposed, no renderer caller |
| popup:hide | main-simple.js:1023 | preload.js:55 (hidePopup) | PopupApp.tsx:161 | ok |
| welcome:get-preference | main-simple.js:1074 | preload.js:58 (getWelcomePreference) | NONE FOUND | FLAG: no renderer caller |
| welcome:set-preference | main-simple.js:1088 | preload.js:59 | WelcomeScreen.tsx:17 | ok |
| welcome:close | main-simple.js:1124 | preload.js:60 (closeWelcome) | welcome-main.tsx:13 | ok |
| app:get-version | main-simple.js:1100 | preload.js:63 (getAppVersion) | CaptureApp.tsx:154, welcome-main.tsx:25 | ok |
| capture:request-reload | main-simple.js:985 | preload.js:67 (requestCaptureReload) | NONE FOUND | FLAG: no renderer caller |
| webgpu:store-transcription | engine-manager.js:857 | preload.js:71 (webgpuStoreTranscription) | CaptureApp.tsx:589 | ok |
| webgpu:init-orchestrator (send) | sent engine-manager.js:635 | preload.js:76 (onWebgpuInitOrchestrator) | CaptureApp.tsx:318 | ok |
| diag:replay-audio (send) | sent main-simple.js:309 | preload.js:83 (onReplayAudio) | CaptureApp.tsx:326 | ok |
| webgpu:dispose-orchestrator (send) | sent engine-manager.js:555 | preload.js:90 (onWebgpuDisposeOrchestrator) | CaptureApp.tsx:361 | ok |
| cloud:get-config | engine-manager.js:742 | preload.js:100 (allowlist) | CaptureApp.tsx:283; SettingsPanel.tsx:316 | ok |
| cloud:configure | engine-manager.js:749 | preload.js:100 (allowlist) | SettingsPanel.tsx:372, 389 | ok |
| cloud:test-connection | engine-manager.js:756 | preload.js:100 (allowlist) | SettingsPanel.tsx:390 | ok |
| engine:get-state | engine-manager.js:786 | preload.js:101 (allowlist) | CaptureApp.tsx:277; PopupApp.tsx:84 | ok |
| engine:status | engine-manager.js:791 | preload.js:101 (allowlist) | NONE FOUND | FLAG: registered + allowlisted, no renderer caller |
| engine:switch-model | engine-manager.js:795 | preload.js:101 (allowlist) | SettingsPanel.tsx:497 | ok |
| engine:list-models | engine-manager.js:799 | preload.js:101 (allowlist) | SettingsPanel.tsx:214 | ok |
| engine:state (main->renderer send) | sent main-simple.js:853 (setStateBroadcaster) | preload.js:119-122 (electron.ipcRenderer.on/removeListener, generic) | CaptureApp.tsx:273, 308; PopupApp.tsx:83, 85 | ok |
| model:ensure | main-simple.js:615 | preload.js:102 (allowlist) | CaptureApp.tsx:178 | ok |
| debug:open-devtools | main-simple.js:1058 | preload.js:103 (allowlist) | PopupApp.tsx:168 | ok |
| debug:renderer-log | main-simple.js:1067 | preload.js:103 (allowlist) | CaptureApp.tsx:402, 406, 410; diag.ts:41 | ok |
| webgpu:check-availability | engine-manager.js:818 | preload.js:104 (allowlist) | SettingsPanel.tsx:299 | ok |
| webgpu:model-status | engine-manager.js:822 | preload.js:104 (allowlist) | SettingsPanel.tsx:520 | ok |
| webgpu:model-ready | engine-manager.js:831 | preload.js:105 (allowlist) | CaptureApp.tsx:94 | ok |
| webgpu:download-progress | engine-manager.js:851 | preload.js:105 (allowlist) | CaptureApp.tsx:111 | ok |
| diag:enabled | main-simple.js:926 | preload.js:106 (allowlist) | CaptureApp.tsx:415 | ok |
| diag:record | main-simple.js:930 | preload.js:106 (allowlist) | diag.ts:48 | ok |
| diag:save-audio | main-simple.js:966 | preload.js:106 (allowlist) | diag.ts:85 | ok |
| app-config:get | main-simple.js:1106 | preload.js:107 (allowlist) | CaptureApp.tsx:291, 534; SettingsPanel.tsx:338 | ok |
| app-config:set | main-simple.js:1110 | preload.js:107 (allowlist) | SettingsPanel.tsx:420, 429 | ok |
| engine:status (duplicate row removed) | | | | see row above |

Flags summary (one side only):
- Registered in main, no renderer caller: popup:copy-and-close, welcome:get-preference, capture:request-reload, engine:status (also allowlisted).
- Note: `ipc.invoke` via `window.electron.ipcRenderer` only accepts allowlisted channels; channels exposed via electronAPI (direct) bypass the allowlist.
- Note: `processAudio` is registered in engine-manager.js:805 but preload exposes it via electronAPI (direct) — fine.
- Note: `model:ensure` registered main-simple.js:615, while engine-manager also registers `webgpu:*`, all paired.

## 8. Promises: waits without timeout, and missing process-level handlers

### 8a. Awaits that could wait forever (no timeout path found)
| file:line | await | timeout path |
|---|---|---|
| app/renderer/app/CaptureApp.tsx:277, 283, 291 | ipc.invoke engine:get-state / cloud:get-config / app-config:get | none; each try/catch but no timeout (main handler awaits readiness) |
| CaptureApp.tsx:94, 111 | invoke webgpu:model-ready / webgpu:download-progress | none |
| CaptureApp.tsx:178 | invoke model:ensure (main awaits modelServer.start and ensureModel, which downloads a ~1.2-2.3GB model) | none found |
| CaptureApp.tsx:622 | electronAPI.processAudio (awaits engine transcribe) | 60s safety timeout (515-524) bumps generation but does NOT cancel the awaited promise |
| CaptureApp.tsx:577, 633 | copyToClipboard | none |
| CaptureApp.tsx:534 | invoke app-config:get inside record path | none |
| SettingsPanel.tsx:214, 299, 316, 338, 372, 389, 390 | invokes (list-models, check-availability, get-config, app-config:get, cloud:configure, cloud:test-connection) | none; cloud:test-connection depends on remote-adapter 10s abort (not all paths) |
| SettingsPanel.tsx:497 | await invoke engine:switch-model (main timeout 60000 in remote-adapter:318 for remote path) | partial |
| SettingsPanel.tsx:520 | poll invoke webgpu:model-status (every 2s) | 150-attempt cap (MAX_POLL_ATTEMPTS, 516) |
| app/renderer/app/webgpu/inference-orchestrator.ts:208 | sendMessage init | silence timeout initStallMs (default 180000) (rearmed on progress) — bounded |
| inference-orchestrator.ts:383 (other sendMessage calls) | worker round-trips | silence timeout rearmed; bounded |
| app/renderer/app/audio/AudioCapture.ts:165, 346 | await getUserMedia | none (CaptureApp start watchdog 25s at 776 forces reset) |
| AudioCapture.ts:183 | await audioContext.resume() | none |
| AudioCapture.ts:288 | await ctx.audioWorklet.addModule(url) | none |
| app/main/main-simple.js:830 | waitForFirstLoad | 15s (bounded) |
| main-simple.js:858 | await engineManager.initializeAndSignalReady() | none found |
| main-simple.js:620 | await modelServer.start() inside model:ensure | none (listen can't really hang) |
| app/main/model-downloader.js:143-149, 261 | Promise.all over range fetches | NONE FOUND (no timeout/abort) — unbounded on stalled server |
| app/stt/adapters/webgpu-bridge-adapter.js:276 | await hidden.webContents.executeJavaScript(GPU_PROBE_SOURCE) | NONE FOUND (code comment at 288 handles failure, not hang) |
| app/stt/engine-manager.js:972 (ffmpeg) | promise settles on 'close' | spawn timeout 30000 (bounded) |
| app/stt/adapters/local-sidecar-adapter.js:95 (sherpa) | promise settles on 'close' | spawn timeout 120000 (bounded) |
| main-simple.js:919 | sleep 60ms | bounded |

### 8b. Process/app-level handlers present
| handler | file:line | present |
|---|---|---|
| process.on('uncaughtException') | main-simple.js:95 | PRESENT (log only) |
| process.on('unhandledRejection') | main-simple.js:98 | PRESENT (log only) |
| webContents 'render-process-gone' (hidden capture window) | main-simple.js:424 | PRESENT (recreates window, capped by MAX_RENDERER_CRASHES) |
| webContents 'render-process-gone' (popup window) | main-simple.js:~470-490 | ABSENT |
| webContents 'render-process-gone' (welcome window) | main-simple.js:~590-600 | ABSENT |
| app 'child-process-gone' | none | ABSENT |
| app 'gpu-process-crashed' (deprecated event) | none | ABSENT |
| worker 'error' | inference-orchestrator.ts:188 | PRESENT (disposeSync) |
| worker 'messageerror' | inference-orchestrator.ts:201 | PRESENT |
| worker 'device-lost' message | inference-orchestrator.ts:172 | PRESENT |
| ffmpeg / sidecar 'error' | engine-manager.js:980, local-sidecar-adapter.js:107 | PRESENT |
| child 'exit' | none (uses 'close') | ABSENT as 'exit' |
| webContents 'unresponsive' / 'did-fail-load' (hidden) | main-simple.js:292-293 (did-fail-load in waitForFirstLoad only) | did-fail-load PRESENT only inside waitForFirstLoad; 'unresponsive' ABSENT |
| ipcMain handler errors (try/catch) | main-simple.js:615 etc. | mixed; many handlers have no try (e.g. 895-900 are trivial) |
| renderer window.onerror / unhandledrejection | renderer code | NONE FOUND in app/renderer |

Leak-relevant absent items: no 'unresponsive' handler, no render-process-gone for popup/welcome, no child kill on quit, no AbortController on model-downloader, no timeout on webgpu-bridge executeJavaScript.
