# S3 — STT engine layer review (read-only)

Scope: `app/stt/*`, `app/stt/adapters/*`. Seams followed: `main-simple.js` (init/quit/crash), `CaptureApp.tsx` (init failure, processAudio call), `capture-plan.ts`.
Probes are in `/tmp/s3probe/` (p1.js, p1b.js, p4.js, p6.js; throwaway, they use `testkit/electron-stub`). Confidence scale: Verified = I ran something; Tested = existing test; Assumed = reasoned from reading.
"KNOWN" = already in BRIDGE.md / `_review/raw/06`. "STILL OPEN" = was found before and the code still has it today.

## Index

| ID | Sev | Title | Conf. |
|---|---|---|---|
| S3-01 | high | Remote retry replays a consumed FormData stream: a 5xx turns into a 120 s hang (STILL OPEN, raw/06 P1) | Verified |
| S3-02 | high | Engine-ready gate depends on an unbounded GPU probe; `initialize()` also does dead probing that delays ready up to 10 s | Verified |
| S3-03 | high | A torn/corrupt `engine-state.json` silently moves a CPU user to GPU (legacy precedence) and persists it; no write is atomic | Verified |
| S3-04 | medium | RemoteAdapter has unbounded awaits (`listModels`, `getHealth` 2nd fetch, `isAvailable` body) | Verified |
| S3-05 | medium | `downloading` has no failure exit: prefetch/ensure failure leaves "47 %" forever; no `failed` state at all (#12 family) | Assumed |
| S3-06 | medium | `ready`/`loading` survive `select()`, persistence, `restore()` and renderer loss; record claims a warm GPU that is gone | Verified (pure fn) / Assumed (crash) |
| S3-07 | medium | A failed transcription destroys the only copy of the audio; no retry, no reason shown | Assumed |
| S3-08 | medium | Endpoint: "Connected" on a base URL but transcription POSTs to `/` | Verified |
| S3-09 | medium | CPU engine pays ffmpeg spawn + Opus round-trip + 1.5 s cold model load per recording (F11 deferred) | Assumed (timing from plan doc) |
| S3-10 | low | Dictated text is written to the debug log | Assumed (read) |
| S3-11 | low | Audio crosses IPC as a `number[]` (8 MB = 444 ms to build, 2x size on the wire, 3-4 copies) | Verified (measured) |
| S3-12 | low | RC-1 residue: seven remaining reads of current state during operations with duration (table below) | Verified/Assumed per row |
| S3-13 | low | Sidecar output handling: unparseable output == "no speech"; chunk-wise utf8; null exit code message; orphan on quit | Assumed |
| S3-14 | low | Remote path ignores system proxy / corporate certs (node-fetch v2) | Assumed |

Refuted and dropped (so nobody re-checks): sidecar stdout/stderr deadlock (both are drained); ffmpeg stdin left open (no read path blocks); `spawn({timeout})` does not work (it does, Node >= 15.13); pending-promise leaks in the WebGPU bridge (there is no request/response correlation in main at all, see Q5); concurrent writers to `engine-state.json` (single-instance lock + sync writes in one process).

---

## Q1. State machine

Two axes, as the file header says: CHOICE (`engine`,`modelId`; only `select()` writes) and CAPABILITY (`status`,`gpu`,`reason`,`progress`).

`status` values: `unknown | loading | downloading | ready | unusable`.

| From | Event (writer) | To |
|---|---|---|
| any | `createState` | `unknown` |
| any | `select(modelId)` | unchanged, except `downloading`->`unknown` if model changed; `unusable` re-derived by `withStatus` |
| any | `restore()` at boot | unchanged except `downloading`->`unknown` (**`ready`/`loading` persist, S3-06**) |
| webgpu only | `applyModelReady(true)` (IPC `webgpu:model-ready`) | `ready` |
| webgpu only | `applyModelReady(false)` | `loading` (**this is #12**) |
| model id matches | `applyDownloadProgress` | `downloading` |
| webgpu + gpu=unusable | `withStatus` | `unusable` (gpu is never updated after boot: `applyGpu` has no production caller, only tests) |

Missing transitions / stuck states:
- `downloading` -> nothing except `applyModelReady` or `select`. A failed prefetch (`main-simple.js` `.catch(log "not fatal")`) never leaves it. S3-05.
- No `failed`. Renderer gives up after 3 strikes (`CaptureApp.tsx:720` console.error "app restart needed") and the record says `loading`; `planCapture` then says "GPU model still loading — it will be ready shortly" forever and **blocks** (the "wait, never auto-fall-back" policy makes this a dead hotkey, not a degraded one). This is exactly BRIDGE #12; design below.
- `gpu` axis is only set at boot. After a boot probe of `unavailable` the WebGPU selection is `unusable` until restart even if the probe was wrong; `webgpu:check-availability` re-probes but does not feed the record.
- Renderer loss (`render-process-gone`, `capture:request-reload`, `main-simple.js:424,982`) never tells EngineManager; see S3-06.

Races checked:
- Switch during transcribe: dispatch is by `options.model` frozen at record start, not `activeAdapter` — correct. Residual: `_needsWavConversion(model)` is evaluated before the ffmpeg await and `_adapterForModel(model)` after it; with `options.model` undefined they can disagree (S3-12 row 1). The renderer always passes a model, so dormant.
- Switch during switch: `_switchGen` guard, committed-before-await, tested (`010b89f`). `_releaseWebGpuOrchestrator()` is sync before any await, fine. Residual: a superseded remote `switchModel` still ends in `this.selectedModel = modelId; _saveConfig()` (`remote-adapter.js:341-342`) — writes the remote adapter's own model to a value the user already left. Harmless today because routing uses the record, low.
- Switch during download: progress keyed on modelId (good). `webgpu:dispose-orchestrator` is ignored while an init is running (`CaptureApp.tsx:362`) so after GPU->CPU the 2.5 GB model finishes loading and stays resident on a CPU user; renderer-owned, flagging only.
- Double init: `initialize()` has one call site; renderer-side `AlreadyLoadingError` covers the other.
- Transcribe before ready: `processAudio` does not await `_readyPromise`; main's hotkey gate (`engineReady`) covers it; `--replay` triggers after ready. OK.
- Recording sent to the wrong engine: not found any more on the main side. Remaining silent drop: S3-07.

## Q2. Timeouts — every await on the transcribe/init/switch/health paths

| Await | Bound | What the user sees if it never answers |
|---|---|---|
| `webgpuAdapter._probeGpu()` -> `executeJavaScript(GPU_PROBE_SOURCE)` (`webgpu-bridge-adapter.js:276`) | **none** | ready gate never opens; tray "starting"; hotkey ignored; Settings/popup `cloud:get-config` hang. S3-02 |
| `remoteAdapter.isAvailable()` in `initialize()` | 10 s abort (headers only) | up to 10 s extra "starting" every boot when a remote is configured and unreachable, result discarded. S3-02 |
| `ipc cloud:get-config`, `engine:get-state` -> `_readyPromise` | none, depends on the above | Settings blank |
| `RemoteAdapter.transcribe` | 120 s node-fetch `timeout` (covers request and body in v2.7) x 3 attempts only if 5xx/system error | renderer gives up at 60 s and ignores the late result; main keeps uploading/waiting up to 120 s (6 min worst case with retries). No cancel (raw/06 P2, KNOWN) |
| `RemoteAdapter.listModels` (`:358`) | **none** | `engine:list-models` never resolves; Settings model list stuck. S3-04 |
| `RemoteAdapter.getHealth` 2nd fetch (`:257`), `isAvailable` body after `clearTimeout` (`:177,186`) | **none** | `getStatus` / `cloud:test-connection` hang on a server that sends headers then stalls. S3-04 |
| `RemoteAdapter.switchModel` | 60 s x up to 3 on 5xx = 3 min (selection already committed, so only the IPC reply and the warning are late) | Settings switch reply late; selection stands |
| `LocalSidecarAdapter.transcribe` | spawn `timeout: 120000` | after 120 s: "sherpa-onnx exited with code null:" (opaque). Renderer gave up at 60 s |
| `_convertWebmToWav` | spawn `timeout: 30000` | "ffmpeg exited with code null" |
| `webgpu` transcribe | n/a: renderer-side; main adapter throws by design | — |
| `setupIPC` `webgpu:check-availability` -> `refreshGpuCapability` | none (same probe) | Settings GPU card never resolves |

Sidecar never answers: bounded at 120 s, user sees a tray error flash only (CaptureApp:639), reason is in the log. Remote black-holes on transcribe: same, but see S3-01 for the 5xx case. Renderer bridge never replies: only the GPU probe can hang (S3-02); the other bridge messages are fire-and-forget.

## Q3. Sidecar process

- Spawn failure (missing/blocked exe, AV quarantine): `error` event -> rejects -> `processAudio` returns `{success:false,error}`. Tray flash only. A blocked-by-AV exe that spawns but dies shows as `exited with code 3221225781: ` with empty stderr — no hint for the user. (S3-13)
- Crash mid-request: `close` code != 0 -> reject; one process per request so there is no state to restart; no backoff needed today. If F11 (warm process) lands, restart policy becomes needed — see S3-09.
- Zombies: none on switch (one-shot). On app quit mid-request the child is not tracked or killed (raw/06 P2, KNOWN, still open); worst case ffmpeg 30 s / sherpa finishes alone, but a hung sherpa outlives the app because the timeout timer dies with the parent. Low.
- Drain: stdout/stderr both consumed, no deadlock. Concatenation is `+= chunk.toString()` per chunk (multi-byte char split, S3-13).
- Orphan after Electron crash: same as quit; also leaves `mvp-echo-audio-*.wav/.webm` in `%TEMP%`, swept at next boot if older than 5 min (`_cleanupOrphanedTempFiles`).
- Cold start: spawn per request, ~1.5 s recognizer construction of ~1.9 s total (plan doc §6 item 5 never settled whether that is model load or process/DLL start), plus an ffmpeg spawn first. Not warmed. S3-09.

## Q4. Remote adapter

- Retry: 500-504 and `error.type==='system'` (ECONNREFUSED/ENOTFOUND also match, so "server offline" costs 3 s of backoff before failing). Timeouts (`request-timeout`) are not retried. Backoff 1 s, 2 s, no jitter — fine for one client.
- Body replay bug: S3-01.
- Error classification: `transcribe` wraps everything into `Remote transcription failed: <msg>`; 401/403 surface as `HTTP 401: Unauthorized - <body>`. Body text (could be large HTML) is appended unbounded to the error message. Low; not listed.
- Large uploads: `readFileSync` (1 copy), `form-data` buffer append (no copy), request streamed. Memory is fine up to tens of MB; the real cost is upstream (S3-11).
- Endpoint validation: only non-empty string. S3-08. `http://` plain is accepted by design (LAN).
- Offline: ECONNREFUSED/ENOTFOUND/ENETUNREACH fail in <= 3 s; a black-holed IP waits for node-fetch's 120 s.
- Auth: Bearer key; stored plaintext (raw/06 P3, KNOWN). Key is also sent on the startup `isAvailable()` probe even when the user never uses remote (S3-02).

## Q5. WebGPU bridge

No request/response layer exists in main. Main -> renderer: `webContents.send('webgpu:init-orchestrator' | 'webgpu:dispose-orchestrator')` (fire and forget) and `executeJavaScript(GPU_PROBE_SOURCE)` (promise). Renderer -> main: `invoke('webgpu:model-ready' | 'webgpu:download-progress' | 'webgpu:store-transcription')`. Consequences:
- No pending-promise map to leak; the only awaited cross-process promise is the probe (S3-02).
- Renderer reload/crash mid-init: the init message is lost, the record keeps the previous `ready`, `WebGpuModelManager._ready` stays true. The new window self-heals only because `CaptureApp` auto-inits on mount; until then the popup/tray/Settings say ready. S3-06.
- Payload copying: `store-transcription` is text only. No audio crosses this bridge (raw PCM stays in the renderer). Good.
- `webgpu:model-ready` / `download-progress` payloads from a superseded worker: progress is guarded by modelId; `model-ready` is guarded only by `state.engine === 'webgpu'` (S3-12 row 5).

## Q6. Fallback

Main never overrides the selection at runtime: `select()` is the only writer of `engine/modelId`, `applyGpu/applyModelReady` cannot. Policy in `planCapture`: GPU not ready -> blocked with a reason, no silent CPU. So "silent override" appears only through persistence:
- **S3-03**: corrupt record -> legacy precedence -> user lands on GPU without having chosen it. That is the one remaining silent override and it is exactly the old bug re-entering through the error path.
- `initialize()` still picks `activeAdapter` by probe order (webgpu > remote > local) and then `_restoreModelSelection` overwrites it; the first assignment is dead (S3-02), not an override.
Failure communication: tray error flash + log only (S3-07). `warning` from `switchModel` is returned to Settings.

## Q7. Persistence (`engine-state.json`)

- Write: `fs.writeFileSync(target, JSON.stringify(...))` — truncate-then-write, not atomic. Same for `toolbar-endpoint-config.json` (endpoint + API key), `local-sidecar-config.json`, `webgpu-adapter-config.json`. S3-03.
- Read: `JSON.parse` in try/catch -> `null` -> falls into `_migrateLegacyConfigs()`. There is no distinction between "first run" and "corrupt", and no `.bak`.
- Concurrent writers: one process, sync, `rev` only in memory. Fine. (`reportDownloadProgress` deliberately does not persist.)
- Migration: `restore()` repairs `engine` from `modelId`, drops `downloading`. It does not validate `status`/`gpu`/`rev`/`endpoint` types: a hand-edited or newer-version record with `status:"foo"` or `rev:"x"` passes straight into the broadcast. Low.
- Ephemeral fields persisted: `select()` keeps the current `status` and `switchModel` saves it, so `ready`/`loading` reach disk. S3-06.

## Q8. Temp files / buffers

- `processAudio` writes `mvp-echo-audio-<ts>-<rand>.webm` and, for the sidecar, a `.wav`; both unlinked in `finally` on success and error. Failure of the write itself also reaches `finally`. Crash/quit leaks are swept at next boot (> 5 min old). Names are unique. No growth over a long session (nothing retained besides `lastTranscription`).
- The cost of that tidiness: the audio is gone the moment the engine fails (S3-07).
- `_cleanupOrphanedTempFiles` does a sync `readdirSync(os.tmpdir())` at startup; only a concern with a pathological temp dir. Not listed.

## Q9. Resource / perf

- Startup: S3-02 (remove dead probes: saves the GPU probe round trip when the saved engine is not webgpu and up to 10 s of remote timeout).
- First transcription after launch on CPU: S3-09. Cheap options first: (a) background-prewarm once after ready: `spawn(sidecar, ['--help'])` and read `model.int8.onnx` into the page cache, so Defender's first-exec scan of the exe + 3 DLLs and the cold disk read are paid before the first press; (b) drop ffmpeg and Opus for the CPU engine: send raw PCM (the capture plan already has a `raw-pcm` mode for GPU), write a 44-byte WAV header in main; (c) persistent server (below).
- Switch speed: `engine:switch-model` replies after `_activateSelection`, i.e. after a remote `/v1/models/switch` of up to 60 s x retries. The selection is already committed and broadcast, so return immediately and report the warning through the record. Low.
- No polling anywhere in the engine layer (`engine:status`, `getStatus`, `getHealth` are unreferenced by the app; `switchAdapter` too). Dead code that can diverge `activeAdapter` from the record — delete.

---

## Findings

### S3-01 — Remote retry replays a consumed FormData stream (high) — STILL OPEN (raw/06 P1) — Verified
- Symptom: a transient 502/503 on the remote engine does not recover; the call hangs until node-fetch's 120 s timeout, then fails. Dictation lost.
- Evidence: `remote-adapter.js:104-109` builds `body: formData` once; `_fetchWithRetry` (`:447-460`) calls `fetch(url, options)` again with the same `options.body` after `await sleep(delay); continue;`. A `form-data` stream is consumed by the first pipe.
- Probe `/tmp/s3probe/p1.js`: local server answers 503 on attempt 1, 200 on attempt 2. Server log: only `{"attempt":1,"cl":"50562","received":50562}`; `transcribe()` still pending after 8 s (attempt 2 never completes a body).
- Trigger: any 500-504 response, or `ECONNRESET` on the first attempt.
- Fix (smallest): build the FormData inside the retry loop. Pass a factory: `_fetchWithRetry(url, () => ({method, headers, body: buildForm()}))`, read the file once into a Buffer outside the loop. Also set `Content-Length` explicitly from `formData.getLengthSync()` is already done by node-fetch; no change.
- Fix (structural): move this adapter to Electron `net.fetch` + global `FormData`/`Blob` + `AbortSignal.timeout()` (also solves S3-04, S3-14; drops `node-fetch` and `form-data`). A Blob body is re-sendable.
- Blast radius: `remote-adapter.js` only (`transcribe`, `switchModel`'s JSON body is a string and already safe). Risk: switching fetch stacks changes redirect/compression/proxy behaviour; do the factory fix first.
- Proof: add `test/remote-retry.test.js` that stands up `http.createServer` returning 503 then 200 and asserts `transcribe()` resolves with `text` and that the server saw `received === content-length` on both attempts (p1.js is the starting point).

### S3-02 — Ready gate is hostage to an unbounded GPU probe; `initialize()` does dead probing (high) — Verified
- Symptom: tray stuck on "starting", hotkey ignored with "received before engine ready", Settings/popup blank (`cloud:get-config` awaits `_readyPromise`). Or, with a configured-but-unreachable remote, a 10 s "starting" at every boot.
- Evidence: `initialize()` `engine-manager.js:108` `await this.webgpuAdapter.isAvailable()` -> `_probeGpu()` -> `await hidden.webContents.executeJavaScript(GPU_PROBE_SOURCE)` (`webgpu-bridge-adapter.js:276`) with no timeout; `main-simple.js:858 await engineManager.initializeAndSignalReady()` gates `engineReady = true` (`:861`). `navigator.gpu.requestAdapter()` can stall on a wedged driver / GPU process restart.
- Dead work: whatever `initialize()` selects is overwritten by `_restoreModelSelection()` -> `_applyState(state)` (`:171`) which always runs (it catches its own errors). Also `webgpuAdapter.isAvailable()` requires `modelManager.isModelDownloaded()` which is `_ready`, always false at boot, so the webgpu branch can never be taken at startup; the remote probe (GET `/v1/models` with the API key) then runs unconditionally if the GPU is "unavailable".
- Probes (`p1b.js`): (1) hidden window whose `executeJavaScript` never resolves -> `initializeAndSignalReady()` and `_readyPromise` both unresolved after 4 s. (2) Remote that accepts and never answers, no GPU: `initialize()` took 10 047 ms and returned `{adapter:'remote',available:false}`, after which the record was restored to something unrelated to that result.
- Fix (smallest): wrap `_probeGpu` in a 5 s race returning `{available:false, indeterminate:true, error:'probe timed out'}` (indeterminate is already the "we could not ask" shape, so callers already do the right thing). In `initialize()` delete the three probe branches; keep only `_cleanupOrphanedTempFiles()` and `_restoreModelSelection()`; return `{adapter: this.activeAdapterName}`.
- Fix (structural): main-side watchdog: `Promise.race([initializeAndSignalReady(), 20 s -> abortInitialization])`, then set `engineReady` with the CPU floor and log loudly. Also bound `webgpu:check-availability` the same way.
- Blast radius: `engine-manager.js` `initialize`; `engine-selection.test.js` (mocks adapters; its "initialize picks X" assertions encode the dead branch — expect to edit them); log line `EngineManager initialized: {...}` changes shape. Regress risk: some test expects `activeAdapterName` after `initialize()` — it is overwritten by restore anyway.
- Proof: unit test with a never-resolving `executeJavaScript` that asserts `initializeAndSignalReady()` settles < 6 s; second test asserting no `fetch` is issued during `initialize()` (stub `remoteAdapter.isAvailable` and assert not called).

### S3-03 — A torn or corrupt `engine-state.json` silently moves a CPU user to GPU, and persists the move (high) — Verified
- Symptom: after a crash/power loss/AV interference during a write, the app comes back on the GPU engine (a 1.2 GB download or a blocked hotkey) without the user ever choosing it. A torn `toolbar-endpoint-config.json` silently drops the endpoint AND the API key.
- Evidence: `_saveEngineState` `engine-manager.js:248` `fs.writeFileSync(target, JSON.stringify(state,null,2))` (truncate, then write; same pattern in `remote-adapter.js:511`, `local-sidecar-adapter.js:34`, `webgpu-bridge-adapter.js:109`). `_loadEngineState` (`:234-243`) returns `null` on any parse error, indistinguishable from first run, so `_restoreModelSelection` takes `|| this._migrateLegacyConfigs()` (`:160`), whose precedence is webgpu first (`:273`). `webgpu-adapter-config.json` is written the first time the user ever picks GPU and is never cleared by a later CPU choice (RELIABILITY-PLAN recorded all three files disagreeing on disk).
- Probe `p4.js`: legacy webgpu config present, `engine-state.json` truncated to `{"rev":7,"engine":"local","modelId":"loc` -> after `_restoreModelSelection()` selected = `webgpu-parakeet-0.6b`, and the persisted record now says webgpu. Literal `null` file gives the same result.
- Fix (smallest): (1) `writeJsonAtomic(path, obj)`: write `path.tmp`, `fs.fsyncSync`, `fs.renameSync` over target (Node uses replace-existing on Windows; retry 3x on EPERM/EBUSY, then fall back to direct write); keep the previous file as `.bak`. (2) in `_loadEngineState`, distinguish `ENOENT` (first run -> migrate) from parse failure (-> try `.bak`; if that fails, DEFAULT local-fast and log "record corrupt, reset to CPU" — never consult legacy, because legacy is only a guess for installs that predate the record).
- Fix (structural): share one `atomic-json.js` helper for all four stores; add a `schemaVersion` and a validator in `restore()` (type-check `rev`, `status` in the known set, `endpoint` shape; unknown -> `unknown`).
- Blast radius: four config writers + the load path; `engine-state.test.js` is pure and unaffected; `engine-selection.test.js` has tests that rely on "no file -> migrate", keep that. Windows rename can fail while an AV scanner holds the target: the retry/fallback covers it.
- Proof: extend `p4.js` into `test/engine-state-persist.test.js`: corrupt file + legacy webgpu config -> expect `local-fast`; truncated `.tmp` left behind -> ignored; kill-during-write simulated by writing a half file to `.tmp` only.

### S3-04 — RemoteAdapter has unbounded awaits (medium) — Verified
- Symptom: Settings model list and "Test connection" spin forever against a server that accepts the connection and stalls (a wedged reverse proxy, a sleeping VM behind a NAT).
- Evidence: `listModels()` `remote-adapter.js:358` `await fetch(.../v1/models)` has no `signal` or `timeout`; `getHealth()` second fetch `:257`; `isAvailable()` calls `clearTimeout(timeoutId)` at `:177` right after headers, then `await response.json()` at `:186` is unbounded. `Promise.all` in `engine-manager.js:689` means one hung adapter hangs `engine:list-models` for all three engines (SettingsPanel `:214`).
- Probe `p1b.js`: black-hole server -> `listModels` unresolved after 12 s; `isAvailable` with headers-then-stalled body unresolved after 14 s; plain black-hole `isAvailable` correctly times out at 10 s.
- Fix (smallest): one helper `_get(path, ms)` that creates the AbortController, keeps the timer alive until the body is fully read (`finally clearTimeout`), used by `isAvailable`, `getHealth` (both fetches), `listModels`. In `listModels` in the manager wrap each adapter in a 5 s race.
- Blast radius: remote adapter and `listModels` in manager; `endpoint-config.test.js`. Low risk.
- Proof: black-hole test from `p1b.js` asserting all four calls settle within their bound.

### S3-05 — `downloading` has no failure exit; there is no `failed` status (medium) — Assumed (pure-function trace + reading `main-simple.js:672-683`)
- Symptom: network drops during the background prefetch -> tray/popup show "Downloading GPU model — 47 %" until the next user action; nothing is downloading. Distinct from #12 but the same missing state.
- Evidence: `reportDownloadProgress` -> `applyDownloadProgress` sets `status:'downloading'`; the only exits are `applyModelReady` and `select`. Prefetch: `.catch((err) => log('ModelStore: prefetch failed (not fatal)...'))` — nothing reaches the record. `progress.at` is stored and never read, so there is no staleness check either.
- Fix (smallest): `applyDownloadFailed(state,{modelId, kind, message})` (see #12 design), called from the prefetch `.catch` and from the `model:ensure` catch. (Structural alternative: derive `stalled` in a selector when `now - progress.at > 30 s`, as a belt.)
- Blast radius: engine-state.js (+ tests), the two catch sites in `main-simple.js` (owned by another reviewer), `capture-plan.ts` reason strings, `engine-status-label.ts`.
- Proof: pure test: `downloading` -> `applyDownloadFailed` -> status `failed`, progress null, reason set; and a main-level test where `ensureModel` rejects.

### S3-06 — `ready`/`loading` outlive their worker (medium) — Verified (pure functions), Assumed (renderer loss)
- Symptom: after GPU -> CPU -> GPU, or after a restart, or after the capture window is recreated, the record/popup/Settings say `ready` while the GPU model is not resident and (re)loading takes seconds to minutes. `planCapture` is safe because it also requires the live `orchestratorReady`, so this is a legibility/trust bug, not a lost recording.
- Evidence: `select()` (`engine-state.js:118-125`) only resets `downloading`. `applyModelReady` returns early when `engine !== 'webgpu'` (`:197`), so the dispose report after GPU->CPU is ignored and `status:'ready'` stays. `switchModel` persists it (`engine-manager.js:591`). `restore()` only normalizes `downloading` (`:176`). `render-process-gone` / `capture:request-reload` (`main-simple.js:424,982`) never reach `EngineManager`; `WebGpuModelManager._ready` also stays true.
- Probe (node -e, pure): `restore({modelId:'webgpu-parakeet-0.6b',status:'ready'})` -> `status:'ready'`; `select(select(createState(),'webgpu-…') ready, 'local-fast')` -> engine `local`, `status:'ready'`.
- Fix (smallest): in `restore()` treat `ready` and `loading` like `downloading` (nothing is loaded at boot). In `select()`: when `engine` or `modelId` changes, reset `ready|loading|downloading` -> `unknown`. Add `EngineManager.noteRendererLost()` called from the two main-simple sites: `modelManager.setReady(false)` + `applyModelReady(state,false)` computed without the engine gate.
- Blast radius: engine-state.js, small hook in main-simple.js. Test `capture-plan.test.mjs` asserts some statuses across select — re-read before changing.
- Proof: unit tests for the three transitions; headless Electron probe (BRIDGE "runs headless") that destroys the hidden window and asserts the broadcast state.

### S3-07 — A failed transcription deletes the only copy of the audio (medium) — Assumed
- Symptom: remote offline, sidecar crash, ffmpeg missing: the user sees a tray error flash; what they said is gone and no reason is shown anywhere but the log file. For the remote engine this is the common case on a laptop that dropped Wi-Fi.
- Evidence: `processAudio` `finally { _cleanupTempFile(webmPath) }` (`engine-manager.js:512-516`) runs on failure too; the renderer (`CaptureApp.tsx:632-635`) sets `trayFlashRef('error')` and keeps nothing; `result.error` is only `console.error`'d.
- Fix (smallest): on failure keep the webm in an app-owned dir (`userData/failed-audio/`, newest 3, delete after 24 h or on next success), return `{success:false, error, audioKept:true}`, and surface `error` in the popup via the existing `transcription-updated` channel. Structural: a "Retry last recording" action routed through `processAudio` with the kept file, on the same model by the plan, not the current selection (RC-1).
- Blast radius: engine-manager.js, popup + preload channel; privacy: audio would touch disk beyond the process lifetime, which conflicts with "audio never leaves the machine" only in spirit (local) but needs an explicit retention rule and a Settings toggle; that is a product decision for the owner.
- Proof: unit test: remote server that 500s -> `processAudio` returns `audioKept` and the file exists; success path leaves no file.

### S3-08 — "Connected" on a base URL but transcription POSTs to `/` (medium) — Verified
- Symptom: user enters `http://host:8000` (or with trailing slash); Settings shows a green connection; every recording then fails with 404/405 or posts to the root. With a trailing slash the probe itself hits `//v1/models`.
- Evidence: `_getBaseUrl()` (`remote-adapter.js:421`) only strips a trailing `/v1/audio/transcriptions`; `isAvailable`/`listModels` use the base, `transcribe` POSTs to `this.endpointUrl` verbatim (`:104`).
- Probe `p6.js` server log: `GET /v1/models`, `POST /`; with trailing slash `GET //v1/models`, `POST /`.
- Fix (smallest): normalize once in `configure()`: parse with `new URL`, reject non-http(s), strip trailing slashes, and store `endpointUrl` as the full transcription URL (append `/v1/audio/transcriptions` when the path is empty or `/v1`); derive base from it.
- Blast radius: `remote-adapter.js` configure/_getBaseUrl; `endpoint-config.test.js` and SettingsPanel round-trip (the field must display what the user typed, normalize only the stored copy or the panel's save-on-change loop will rewrite the field).
- Proof: `p6.js` as a test: base, base+slash, full URL all give `POST /v1/audio/transcriptions`.

### S3-09 — CPU engine cost per recording; first press after launch is the slowest (medium) — KNOWN as F11/#31 (deferred); concrete options below — Assumed
- Symptom: every CPU dictation pays: ffmpeg process start + WebM decode/resample, then sherpa process start + DLL load + ~1.5 s model construction; first press after launch additionally pays Defender's first-exec scan of two exes and four DLLs and a cold read of the model file.
- Evidence: `engine-manager.js:459-466` (ffmpeg per call), `local-sidecar-adapter.js:95` (spawn per call), `.claude/rules/stt.md` "Keep models loaded".
- Options, cheapest first:
  1. Prewarm after `engineReady`: `spawn(binary, ['--help'])` once and `fs.createReadStream(model).resume()` to fill the page cache. Costs nothing at press time, removes first-press AV/disk penalty. Does not remove the 1.5 s recognizer build.
  2. Remove ffmpeg and Opus for the local engine: add `raw-pcm` capture for `engine==='local'` (the renderer already has this mode for GPU) and write a 44-byte WAV header in main. Saves a process spawn per call and the lossy Opus step; also in line with the project note "raw PCM only, no codecs" for Parakeet-family models. This is a renderer change (capture-plan `mode`), so coordinate with that reviewer.
  3. Persistent recognizer. The sherpa-onnx release ships `sherpa-onnx-offline-websocket-server` (docs: `--port`, `--num-work-threads`, `--tokens`, model flags, `--max-utterance-length`); `sherpa-onnx-bin/` currently contains only the offline exe + DLLs, so it would have to be bundled. Unverified from the docs I could fetch: that the C++ server accepts `--nemo-ctc-model` (the help shown lists transducer and paraformer only) and the exact client wire format. Verify both before building. If it works: lazily spawn once on a random free loopback port after `engineReady`, connect with `ws`, on `close`/`error` mark dead and respawn with 1 s/2 s/4 s backoff capped at 3 tries then fall back to one-shot spawn, `kill()` it in `before-quit` (with `taskkill /T /F` on Windows because `child.kill()` does not kill a tree), and register `app.on('will-quit')`. Bind 127.0.0.1 only.
  4. First settle RELIABILITY-PLAN §6 item 5 (is 1.485 s model load or process start?) with two timed runs of the exe on the same wav.
- Blast radius: 1 touches main only; 2 touches capture-plan, CaptureApp, engine-manager `_needsWavConversion`; 3 adds a lifecycle surface to local-sidecar-adapter plus packaging (`extraResources`, one more exe).
- Proof: timed `--replay` of one wav before/after, 10 runs, first-after-boot separated.

### S3-10 — Dictated text is written to the debug log (low) — Assumed (read)
- Evidence: `local-sidecar-adapter.js:114` logs full stdout (`stdout.trim()`) and `:125` `log('... parsed text: "' + text + '"')`. The logger writes `%TEMP%\mvp-echo-toolbar-debug.log`, up to 5 MB, rolling, never deleted. Project goal: privacy-first, no telemetry.
- Fix: log length only (`parsed ${text.length} chars`); log stderr only on non-zero exit. One-line change; no behavioural blast radius. Proof: grep the log after a replay.

### S3-11 — Audio crosses IPC as a `number[]` (low) — Verified (measured)
- Evidence: `CaptureApp.tsx:621 Array.from(new Uint8Array(audioBuffer))`, `engine-manager.js:452 Buffer.from(audioData)`. Measured on an 8 MB buffer (`p4.js`): `Array.from` 444 ms, serialized size 16 MB (2x), `deserialize + Buffer.from` 398 ms; a `Uint8Array` serializes in 3 ms at 8 MB. Typical clips (1-8 s) are a few hundred KB so this is invisible there; a long dictation (several minutes) blocks the renderer/main for a visible fraction of a second and spikes memory.
- Fix: send the `Uint8Array` (Electron IPC structured-clones it) and keep `Buffer.from(audioData)` working for both (it already accepts typed arrays). Blast radius: preload signature type, CaptureApp call site, the `processAudio` handler's `audioArray.length` log. Proof: replay a 5-minute wav and compare IPC time.

### S3-12 — RC-1 residue: every remaining read of "current state" during an operation with duration (low) — see table for confidence
Question (a): where is `this.activeAdapter` / `activeAdapterName` / `state.engine` / `selectedModelId` consulted while something is in flight, and is it an RC-1 instance (decides "what is this operation about" from "what is selected")?

| # | Location | What it does | RC-1? |
|---|---|---|---|
| 1 | `engine-manager.js:314` `_adapterForModel(undefined)` -> `this.activeAdapter`, and `:459` vs `:476` evaluating `_needsWavConversion` and `_adapterForModel` on either side of the ffmpeg await | with no model named, the conversion decision and the dispatch can read different adapters if the user switches during the 30 s ffmpeg window (convert for local, dispatch to remote, or vice versa) | Yes, dormant: the renderer always names a model. Fix: resolve the adapter once, before any await, and pass it down; make a missing `options.model` an error. Assumed |
| 2 | `:509` `engine: \`${this.activeAdapterName} (error)\`` in the failure result | labels a failure with whatever is selected NOW, not the engine that failed (after a switch it names the wrong engine in the popup meta) | Yes, cosmetic. Use `adapter` resolved in row 1. Assumed |
| 3 | `:673-679` `getStatus()` reads `this.activeAdapter.getHealth()` then `this.activeAdapterName` after the await | health of adapter A labelled as B if a switch lands during the (10 s+) await | Yes, but the channel `engine:status` has no caller (preload whitelist only). Delete or capture both before the await. Assumed |
| 4 | `:695-699` `listModels` `adjustState` reads `this.activeAdapterName` after `Promise.all` | "loaded" shown for the engine that was active when the call started | Yes, low; capture before the await (and S3-04 bounds the await). Assumed |
| 5 | `engine-state.js:197` `applyModelReady` gates on `engine === 'webgpu'` | its own comment says the guard is the wrong one; a `ready` from a worker for another model, or a stale `false` after a GPU->CPU->GPU round trip, lands on whatever webgpu selection is current | Yes. Payload should carry `modelId`; guard like `applyDownloadProgress`. Today only one webgpu model exists so impact is nil; becomes real with a second GPU model. Verified by reading + S3-06 probe |
| 6 | `local-sidecar-adapter.js:76` `transcribe(path, options)` uses `this.activeModelId`, ignoring `options.model` | the CPU engine decodes with "whichever local model is active" rather than the model the recording's plan named | Yes, dormant: `LocalModelManager` registers a single model. Same for `webgpu-bridge-adapter.js:145` (`isAvailable` on `this.activeModelId`). Assumed |
| 7 | `engine-manager.js:524-541` `switchAdapter()` | sets `activeAdapter` without touching the record: can make `activeAdapter` disagree with `state.engine` | No longer called anywhere (grep: no callers). Delete. Verified (grep) |
| 8 | `main-simple.js:662,676` prefetch captures `state = engineManager.state` once, then reports progress with `state.modelId` | captured at start, keyed by model: correct. Listed because it reads `engineManager.state.engine` to decide whether to start | No (it is a start-time decision) |
| — | `getCloudConfig` `selectedModel: this.selectedModelId`, `_applyState` | a query for the current selection, answered by the record | No (the question IS "what is selected") |

Blast radius for all: engine-manager.js, engine-state.js, two adapters; `engine-selection.test.js`, `capture-plan.test.mjs`. Proof: one test per row 1/2/4 that fires `switchModel()` between the await points with a stubbed slow adapter and asserts the result names the originating engine.

### S3-13 — Sidecar output handling (low) — Assumed
- Unparseable == silence: `_parseOutput` returns `''` when no JSON line is found (`:164`), and `transcribe` resolves success with empty text; the renderer treats empty text as "no speech" (`tray ready`, no flash). A change in the binary's output format (or ANSI/log noise on the JSON line) would present as the engine "hearing nothing" — the most confusing failure mode this app has had. Fix: if exit code 0 and no JSON line found, reject with `unparseable sherpa output (<first 200 chars>)`. Proof: unit test feeding noise.
- `stdout += chunk.toString()` splits multi-byte UTF-8 across chunks; use `child.stdout.setEncoding('utf8')`.
- Timeout kill yields `code null` -> "exited with code null: " (`:118`); use the `close(code, signal)` second arg and say "timed out after 120 s". Non-zero Windows NTSTATUS codes (e.g. 3221225781 = missing DLL) should map to "sidecar failed to start (blocked or damaged install?)".
- Not tracked on quit (raw/06 P2, KNOWN). `--num-threads=4` is hard-coded; on a 2-core machine it oversubscribes. Low.

### S3-14 — Remote adapter ignores system proxy/PAC and corporate certificate stores (low) — Assumed
- node-fetch v2 uses Node's network stack; `main-simple.js` already documents that `net.fetch` exists precisely because Node's stack breaks corporate-proxy users, and uses it for the model download. The remote adapter does not. Fix is the structural option in S3-01. Blast radius: only users on managed networks.

---

## BRIDGE #12 — failure classification design ("a failed model load reads as loading forever")

Principle: classify by WHERE in the pipeline the failure happened and by positive evidence, not by regex on the message; and let only one class ever touch the capability axis.

1. New record fields (engine-state.js, pure):
   - `status: 'failed'` (new), plus `failure: { kind, phase, message, at, attempts, retriable } | null`.
   - `kind` is one of:
     - `transport`: any failure in the fetch/verify-bytes phase (HTTP status, `ERR_*`, DNS, reset, timeout, "sent nothing", checksum mismatch of a partial file). Meaning: "could not get the bytes". Says nothing about capability. Retriable, with backoff.
     - `capability`: only when bytes are VERIFIED complete (size/hash from the manifest) AND the failure is raised in `session-create`/`device` phase (WebGPU `createSession`/shader compile error, `device-lost`, OOM on allocation) — positive evidence the hardware or driver cannot run it. May set `gpu: 'unusable'` for THIS SESSION ONLY (never persisted — `restore()` already recomputes `gpu`), and may condemn the fp16 variant (the current `isTransport` regex in `CaptureApp.tsx:195` becomes this rule; it is the same lesson implemented by string-matching).
     - `cancelled`: dispose/supersede/`Initialization cancelled` — NOT a failure; leaves the record untouched.
     - `unknown`: anything not provably one of the above. Treated like transport for state (retriable, no verdict, no deletion) and logged with the full error.
2. Where classification happens: in the worker/orchestrator, where the phase is known, not in the catch of `initWebGpuOrchestrator`. The worker tags errors it throws: `{phase: 'fetch'|'verify'|'session-create'|'warmup'|'device', cause}` and the orchestrator forwards the tag in the rejection. `CaptureApp`'s catch just forwards `{modelId, phase, message}` to main via a new IPC `webgpu:model-failed` (add to the preload whitelist; `test/ipc-contract.test.js` will fail until you do). The classification table lives in ONE pure function in `engine-state.js`: `classifyFailure({phase,message}) -> kind` (testable; main-process side so the renderer cannot drift).
3. New pure transition `applyModelFailed(state, {modelId, phase, message, at})`:
   - guard on `modelId === state.modelId` (RC-1: what the failure is ABOUT);
   - `capability` -> `status:'failed'`, `gpu:'unusable'`, reason "This GPU could not run the model: …", offer CPU;
   - `transport`/`unknown` -> `status:'failed'`, `gpu` unchanged, reason "Could not download the GPU model (offline?). Will retry; CPU engine is available.", `attempts+1`, `retriable:true`;
   - clears `progress`.
   `applyDownloadFailed` (S3-05) is the same function with `phase:'fetch'`, so the prefetch `.catch` and the renderer path converge.
4. Exits from `failed`: `applyModelReady(true)` -> `ready`; `select()` of a different model resets; explicit `webgpu:retry` IPC (Settings "Retry" button, also what a hotkey press does when `retriable`) -> `loading`, `attempts` kept; automatic retry timer in main with backoff 15 s/60 s/5 min capped, only for `transport`/`unknown`, only while `engine==='webgpu'` and no recording is active; `capability` failures are not auto-retried within the session but ARE retried at next boot (because `gpu` is recomputed, not persisted — a driver update fixes it without the user doing anything).
5. What it must never do (the 1.2 GB encoder lesson): `transport`/`unknown` may not set `gpu`, may not condemn fp16, may not prune any cache, and the only side effect is the record and a log line. Cache pruning keyed on a `capability` verdict should additionally require two consecutive capability failures on verified bytes.
6. Surface: `planCapture` gets a `failed` branch before the "GPU model still loading" else-branch: `blockedKind:'error'` for capability, `'wait'` with "retrying in Ns" for transport; `engine-status-label.ts` gets the same. This is what removes the "wait for something that is never coming".
7. Persistence: `failure` is NOT persisted (like `progress`): `restore()` normalizes `failed` -> `unknown`, same treatment as `downloading`, so a transient failure cannot become a permanent label.
8. Tests (pure, no Electron): transport failure never sets `gpu`; capability on unverified bytes is downgraded to `unknown`; `cancelled` is a no-op; stale `modelId` is dropped; `failed -> ready` on success; restore drops `failed`; table-driven `classifyFailure`. Seam test: reject `ensureModel` -> record ends `failed/transport` and `model:ensure` still returns `{success:false}`.
9. Cost/risk: engine-state.js + 1 IPC + 2 catch sites + orchestrator error tagging + capture-plan/label strings. It touches renderer files owned by others; do the pure part and the main IPC first (they are inert until the renderer sends the new message), then wire the renderer.

## Context7 notes used
- node-fetch: v2 has the `timeout` option (v3 removed it; docs recommend `AbortSignal`). v2.7.0 is pinned in `package.json`, consistent with S3-01/S3-04 reasoning. (No v2.7 indexed docs; v2 behaviour for `timeout` covering the body I know from the v2 source: `body-timeout`.)
- sherpa-onnx docs: `sherpa-onnx-offline-websocket-server` exists with `--port`, `--num-work-threads`, `--max-batch-size`, `--max-utterance-length`; transducer and paraformer shown, NeMo CTC only demonstrated for the Python server. Hence S3-09 option 3 is flagged unverified.
