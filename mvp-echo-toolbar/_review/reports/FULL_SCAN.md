# FULL_SCAN — reliability, resource and polish review

_2026-11-27 · v3.1.0 on `dev` at `3b3bf4e` · scope: this folder only (`mvp-echo-toolbar/mvp-echo-toolbar`) · review only, no app code changed._

## Bottom line

The transcription engine is fast and the pure logic is well tested. What makes the app hang, crash, or look like it has, is the same thing `BRIDGE.md` already names: **the wiring between modules**. This scan found about 65 items, 16 of them high severity, and they fall into four shapes:

1. **Waits with no upper bound.** A GPU probe, a model download, a remote retry and a load-retry loop can each run forever.
2. **Failure with no exit and no signal.** The tray says "Ready" while the model is loading, failed, or gone.
3. **Nothing watches for the events that kill a tray app.** GPU-process crash, sleep/resume, an unresponsive window, a dead hotkey.
4. **Startup pays for packaging.** The portable exe unpacks 708 MB on every launch.

Performance of transcription itself is settled (`BRIDGE.md`, "Performance is settled") and was not reopened.

## How to read this

- **Evidence lives in `_review/full-scan/raw/`.** This file points at it and does not repeat it. Every finding there has `file:line`, quoted code, fix options and a proof step.
- **IDs here are prefixed by source**, because three raw reports each number from `S3-01`:

| Prefix | Raw report | Its own IDs |
|---|---|---|
| `MP-nn` | `raw/S3-main-process.md` | `S3-nn` |
| `EN-nn` | `raw/S3-stt-engines.md` | `S3-nn` |
| `CW-nn` | `raw/S3-capture-webgpu.md` | `S3-nn`, plus `XB-1` |
| `UX-nn` | `raw/S3-ux-polish.md` | `UX-nn` |
| `INV` | `raw/H1-resource-inventory.md` | tables 1–8 |
| `HYG` | `raw/H1-process-hygiene.md` | sections 1–6 |

- **Confidence** uses the scale from `PLAN.md`: Verified, Probed, Tested, Assumed. "Checked" in the tables below means the controller re-read the cited code after the reviewer reported. Most findings are **Assumed** (read from code on a headless Linux box). Nothing here was observed on Windows. Each area starts with a probe for that reason.

## The 16 high-severity findings

| ID | What the user experiences | Confidence | Area |
|---|---|---|---|
| CW-01 | A failed GPU model load retries without limit; log floods, app looks frozen | Probed (loop) + Checked | B |
| MP-02 / EN-02 | One hung GPU probe leaves the app at "Starting up…" forever | Verified by probe (EN), Assumed (MP) | B |
| MP-03 | A stalled model download never times out and blocks every later attempt until restart | Verified by probe | B |
| EN-01 | A remote 5xx turns into a 120 s hang (retry re-sends a consumed stream) | Verified by probe | B |
| MP-04 | Renderer crash-loop breaker never trips; tray says "Ready" after a crash | Assumed + Checked (counter reset) | D |
| MP-05 | Hotkey path is open-loop; several states leave it permanently dead | Assumed | D |
| CW-03 | A wedged microphone engine is never rebuilt; "talk now" chirp plays with no audio | Assumed | E |
| CW-02 | A non-capability error permanently condemns fp16 → 2.4 GB re-download | Assumed | C |
| EN-03 | A torn `engine-state.json` silently moves a CPU user to GPU; API key can be lost | Verified by probe | I |
| MP-01 | Portable exe unpacks and deletes 708 MB on every launch | Verified on Linux (12–16 s decode); Windows magnitude Assumed | G |
| UX-01 | Tray shows "Ready" while the GPU model is loading or unusable | Assumed + Checked | F |
| UX-02 | A refused hotkey press explains itself only in the console | Assumed + Checked | F |
| UX-03 | An empty result is silent; user may paste the previous clipboard | Assumed | F |
| UX-04 | Errors show a red flash and the word "Error", no reason, no sound | Assumed | F |
| UX-05 / MP-06 | Hotkey registration failure is only logged; tray still advertises the hotkey | Assumed + Checked | F |
| HYG-1 | `npm test` runs 0 tests on Node 22 and CI never runs tests at all | Verified on this box | A |

## Order of work

```
A  Test gate ──┬─> B  Bounded waits ──> C  Failure state ──> F  Every state has a signal
               ├─> D  Crash / sleep / quit survival
               ├─> E  Never lose a recording
               ├─> I  Durable config + privacy
               └─> G  Startup + packaging      (needs a product decision first)
H  CPU + remote engines   (after B)
J  Product gaps           (after F)
K  Hygiene                (any time)
```

**Shared files decide what can run in parallel.** `CaptureApp.tsx` is touched by B, C, E and F. `main-simple.js` is touched by D, F and G. `engine-manager.js` is touched by B, C, H and I. Areas that share a file run one after another, or under one captain with disjoint line ownership. Safe to run alongside anything: A, K, and the packaging half of G.

**Rules every area inherits** (from `BRIDGE.md`, "The expensive lessons"):

- Never default-enable an unproven mechanism. New behaviour ships behind a flag until a Windows log shows it.
- A transport error is never a verdict about capability.
- Bounds live at the resource being exhausted, not at each caller.
- Enumerate what a user can do during any operation with duration: press again, switch, quit.
- One area per release where practical, so a bug report points at one change.
- Gate at every commit: `npm run typecheck && npm test && npm run build`.

---

# Research areas

Each area is self-contained. An agent picking one up reads `BRIDGE.md`, this section, and the named raw findings, then starts with the probe.

## A — Make the test gate real

- **Goal:** the gate in `BRIDGE.md` actually runs, locally and in CI.
- **Findings:** HYG §1 (`npm test` → `ERR_UNSUPPORTED_DIR_IMPORT`, 0 tests, exit 1 on Node 22.23.5), HYG §3 (CI runs `npm install`, `build`, `dist`; no test step), HYG §2 (untested: `remote-adapter.js` 519 lines, `whisper-remote.js` 447, `main-simple.js` lifecycle).
- **Files:** `package.json` (`test` script), `../.github/workflows/build-electron-app.yml`.
- **Depends on:** nothing. Everything else depends on this.
- **Blast radius:** tiny. Risk is CI going red on a test that only passes locally.
- **Unknown to settle first:** does the same command pass on Node 24 (CI's version)? One run answers it.
- **Options:** (1) point the script at a glob (`test/*.test.*`) that works on 22 and 24; (2) add `npm run typecheck && npm test` to CI before `dist`; (3) later, commit a lockfile and use `npm ci` (already marked "ask first" in root `CLAUDE.md`).
- **Proof:** `npm test` reports 313 passing on both Node versions; a CI run shows the step.
- **Tier:** `S2`, one worker.

## B — Bounded waits and retry loops ("it hangs")

- **Goal:** no operation can wait forever, and no failure can re-trigger itself.
- **Findings:**
  - CW-01 load-retry loop. The three-strike limit guards only the hotkey path (`CaptureApp.tsx:719`); the `engine:state` handler re-inits with no check (`CaptureApp.tsx:265`), and each failure makes main rebroadcast (`engine-manager.js:831-837`).
  - MP-02 / EN-02 GPU probe has no timeout (`engine-manager.js:108`, `webgpu-bridge-adapter.js:276`). EN-02 also covers dead probing that costs up to 10 s per boot with a stale remote.
  - MP-03 / CW-08 downloads have no stall timeout or abort; single-flight turns one stall into a session-long lock (`model-downloader.js`, `single-flight.ts`).
  - EN-01 remote retry replays a consumed `FormData` (`remote-adapter.js:448`). EN-04 other unbounded remote awaits.
  - CW-07 "gave up after 3" has no reset or cooldown. MP-08 the 15 s first-load deadline is a permanent verdict. MP-13 `countdown:update` can hang.
  - INV table 8 lists every await with no timeout.
- **Files:** `app/renderer/app/CaptureApp.tsx`, `single-flight.ts`, `app/stt/engine-manager.js`, `adapters/webgpu-bridge-adapter.js`, `adapters/remote-adapter.js`, `app/main/model-downloader.js`.
- **Depends on:** A. **Blocks:** C, H.
- **Blast radius:** medium-high. A timeout set too short marks a healthy slow machine as failed (a cold 1.2 GB load on a 4 GB card is legitimately slow). Changing the init trigger touches the path that was fixed three times already.
- **Options:**
  - Loop: put the strike count and a backoff inside the single-flighted init itself, so all three call sites inherit it; and have main skip a rebroadcast when the visible record did not change.
  - Probe: race `executeJavaScript` against a deadline and treat a timeout as "unknown, retry later", never as "no GPU".
  - Downloads: per-chunk stall timer plus `AbortController`; single-flight entries expire on settle or abort.
  - Remote: rebuild the form body per attempt, or retry only before the body is sent.
  - Strikes: reset on a user action (hotkey press, engine re-select) and after a cooldown.
- **Proof:** unit tests with a fake clock for each bound; the loop probe in `/tmp/probe-loop` (described in `raw/S3-capture-webgpu.md`) rewritten as a test that must terminate; black-hole and 5xx servers as in `raw/S3-stt-engines.md` §probes.
- **Tier:** `S3` captain, two lanes (renderer files / main+stt files). `O4` review of the init-trigger change only.

## C — A real failure state (BRIDGE #12)

- **Goal:** a model that failed to load says so, offers a retry, and never damages what is on disk.
- **Findings:** EN-05 `downloading` has no failure exit; EN-06 `ready`/`loading` survive selection, persistence and renderer loss; CW-02 fp16 condemned by message regex (`CaptureApp.tsx:215`), marker never clears; CW-06 device loss never reported to main; CW-10 model stays resident after a dispose-ignored load; XB-1 prefetch of `fp16` with no capability check (`main-simple.js:663`) against a prune in `model-store.js:219`, about 3.6 GB of churn per launch on machines without `shader-f16`.
- **Design to start from:** `raw/S3-stt-engines.md`, "#12 failure-classification design". Classify by pipeline phase tagged in the worker, not by message text. Kinds: transport, capability, cancelled, unknown. Only a capability failure on verified bytes may touch the GPU verdict, and only for the session. `failed` is never persisted.
- **Files:** `app/stt/engine-state.js`, `engine-manager.js`, `app/renderer/app/webgpu/inference-worker.ts`, `inference-orchestrator.ts`, `CaptureApp.tsx`, `app/main/main-simple.js` (prefetch), `model-store.js` (prune), `preload.js` (new channels).
- **Depends on:** A, B. **Blocks:** F.
- **Blast radius:** the highest in this document. A misclassification is what once deleted a user's 1.2 GB encoder. Pruning must become impossible on any path that has not just loaded the replacement successfully.
- **Options:** (1) smallest: stop the damage only — never prune on failure, gate prefetch on the capability the renderer reports, let the fp16 marker expire; (2) full: the `failed` status with retry and backoff from the design above.
- **Proof:** table-driven tests of the classifier; a headless Electron probe in the style of `_review/loopback-probe/` that kills the model server mid-load and asserts the files on disk are untouched; then a Windows cold run with a log, behind a flag.
- **Tier:** `S3` build, `O4` adversarial review before the flag flips. Do option 1 first as its own commit.

## D — Survive crashes, sleep and quit (main process)

- **Goal:** the tray never sits there dead; quit and relaunch are clean and bounded.
- **Findings:** MP-04 crash counter resets on `did-finish-load` (`main-simple.js:417`), so a crash-after-load loops; MP-05 hotkey fire-and-forget, `engineReady` never cleared; MP-12 no `child-process-gone`, `unresponsive`, popup/welcome crash, or `powerMonitor` handling (absence confirmed); MP-11 quit has no `isQuitting` flag, no watchdog, leaves `.part` files; INV table 3 no `.kill()` anywhere in `app/`; MP-09 a second launch clears the log and sweeps temp audio before the lock check (`main-simple.js:105` vs `:172`); MP-07 a bad `shortcut` value leaves a zombie holding the lock.
- **Files:** `app/main/main-simple.js`, `tray-manager.js`, `app/stt/adapters/local-sidecar-adapter.js` (track and kill the child).
- **Depends on:** A. Shares `main-simple.js` with F and G.
- **Blast radius:** medium. Recreating windows on GPU loss can itself loop; a quit watchdog can cut off a legitimate final write. `main-simple.js` lifecycle has no tests, so add a seam before changing it.
- **Options:** move the lock check above all startup side effects (small, safe, do first); count crashes in a time window rather than resetting on load; add `child-process-gone` (type `GPU`) and `powerMonitor` `resume` handlers that re-verify hotkey, capture window and model readiness; keep a set of live children and kill them in `before-quit`; validate `shortcut` and fall back to the default.
- **Proof:** headless Electron (`--ozone-platform=headless`, see `BRIDGE.md` tooling) with `webContents.forcefullyCrashRenderer()` and `app.exit` paths; a Windows sleep/resume and "kill GPU process from Task Manager" checklist with `--diag` logs.
- **Tier:** `S3`, one worker (single file dominates).

## E — Never lose a recording (capture path)

- **Goal:** audio the user spoke is either transcribed or kept, and a broken mic repairs itself.
- **Findings:** CW-03 `teardownRawEngine` has no caller, nothing listens to `statechange`, `interrupted` unhandled (also CW-12); CW-04 stop routes on live `isReady()` (`CaptureApp.tsx:527`) so GPU loss mid-recording drops the audio; CW-05 / EN-07 a failed or timed-out transcription deletes the only copy, and the fixed 60 s safety timeout is not scaled to length; CW-09 mic loss mid-recording discards captured PCM, track mute only logged; INV table 5 release gaps (`MediaRecorder`, worker listeners, `OfflineAudioContext`).
- **Files:** `app/renderer/app/audio/AudioCapture.ts`, `capture-plan.ts`, `CaptureApp.tsx` (stop and process path), `app/stt/engine-manager.js` (temp-file delete).
- **Depends on:** A. Shares `CaptureApp.tsx` with B, C, F.
- **Blast radius:** medium. Rebuilding the capture engine touches the Jabra warm-up dead-window fix (memory: RAM-loop diagnosis). Keeping audio after failure touches the "always clean up temp files" rule; a kept recording needs a bound and a cleanup.
- **Constraint:** raw PCM only. No filters, no codecs.
- **Options:** rebuild the engine when frames stay at zero past the readiness window or on `statechange`; freeze the stop route in the capture plan (it is already frozen for start); keep the last failed recording in memory or one temp file and offer one retry; scale the safety timeout to audio length.
- **Proof:** `test/audio-capture.test.mjs` and `capture-plan.test.mjs` extended; `--replay=<file.wav>` for the retry path; a Windows unplug-headset-mid-sentence check.
- **Tier:** `S3`, one worker.

## F — Every state has a signal ("it appears to hang")

- **Goal:** the user can always tell what the app is doing and why a press did nothing.
- **Findings:** the state matrix in `raw/S3-ux-polish.md` §1 is the spec. UX-01 tray baseline knows only `downloading` vs everything else (`CaptureApp.tsx:250`); UX-02 refusal reason goes to `console.warn` (`CaptureApp.tsx:747`); UX-03 empty result silent; UX-04 bare "Error"; UX-05 / MP-06 hotkey registration failure only logged (`main-simple.js:822`); UX-06 presses during processing dropped silently; UX-12 sounds quiet, no volume or mute; UX-15 countdown shows "0:00" in its first second.
- **Files:** `app/main/tray-manager.js`, `app/renderer/app/tray-flash.ts`, `engine-status-label.ts`, `CaptureApp.tsx` (tray mapping), `audio/*-sound.ts`, `PopupApp.tsx`.
- **Depends on:** C for the `failed` state. UX-02, UX-03, UX-05 and UX-15 do not depend on C and can go first.
- **Blast radius:** low-medium. The tray has blinked before from over-eager updates (`1fb92ab`); keep the "push only when the visible rendering changes" rule. New sounds must not stack.
- **Options:** extend the baseline mapping to `loading` and `failed`; put the refusal reason in the tray tooltip plus a distinct sound; a distinct "nothing heard" cue that leaves the clipboard alone; tray tooltip and popup banner when the hotkey could not be registered.
- **Proof:** `test/tray-flash.test.mjs`, `engine-status-label.test.mjs`, `tray-manager.test.js` extended to cover every row of the matrix.
- **Tier:** `S3`, one worker. Wording is the maintainer's call.

## G — Startup and packaging

- **Goal:** double-click to "can dictate" in a couple of seconds.
- **Findings:** MP-01 portable target self-extracts 708 MB per launch; HYG §3 payload: `node_modules/**` 554 MB matched by `files`, renderer sources and `test-*.html` shipped, `app/stt` shipped twice, sherpa bundle 180–306 MB, no code signing, no updater; MP-14 model-server read stream at 64 KiB (`highWaterMark`) doubles model load time (measured 2.7 s → 1.4 s per 1.2 GB on Linux); MP-18 startup ordering; EN-02 dead probing at boot; MP-10 progress broadcast per network chunk (18.9k calls per download).
- **Files:** `package.json` `build` block, `app/main/model-server.js`, `main-simple.js` (ordering), `../.github/workflows/build-electron-app.yml`.
- **Depends on:** A. **Needs a product decision:** installer or portable (see the open decision at the end).
- **Blast radius:** an installer changes where the app lives and how users update; `app.relaunch()` and the `UserGpuPreferences` registry key (must match the exe name) both depend on the exe path. Trimming `files` can drop something the app loads at runtime; verify with a packaged run, not a dev run.
- **Options, by expected win:** (1) stop self-extracting: NSIS one-click per-user, or portable with `useZip` and a fixed `unpackDirName` so later launches reuse the unpack, estimated −10 to −20 s (Windows figure Assumed); (2) trim the payload: exclude dev dependencies, sources and test pages, single copy of `app/stt`; (3) `highWaterMark: 1 << 20`; (4) throttle progress to whole percents at the source.
- **Unknown to settle first:** a timed cold and warm launch of the current exe on Windows. No per-stage timing exists today.
- **Proof:** build locally under wine (about 4 minutes, `BRIDGE.md`), compare exe and unpacked size, then time launches on the XPS and the 3090 box.
- **Tier:** `S3`, one worker; `windows-packager` agent fits the packaging half.

## H — CPU and remote engines

- **Goal:** the non-GPU engines are as dependable and quick as the GPU one.
- **Findings:** EN-09 CPU path pays an ffmpeg spawn, an Opus round-trip and a cold sherpa load per recording; EN-11 / MP-17 audio crosses IPC as `number[]` (444 ms to build 8 MB vs 3 ms typed, measured); EN-08 Settings shows "Connected" for a base URL that transcription then POSTs to `/`; EN-13 unparseable sidecar output reads as "no speech"; EN-14 remote ignores system proxy and corporate certificates; UX-10 endpoint not validated; HYG §4 `form-data` high advisory (GHSA-hmw2-7cc7-3qxx), `node-fetch` v2; HYG §2 both remote files untested.
- **Files:** `app/stt/adapters/local-sidecar-adapter.js`, `adapters/remote-adapter.js`, `whisper-remote.js`, `engine-manager.js` (ffmpeg, IPC payload), `preload.js`.
- **Depends on:** A, B (EN-01 lives in the same retry code).
- **Blast radius:** medium. Replacing `node-fetch`/`form-data` with Node 24's built-in `fetch` and `FormData` removes the advisory and fixes EN-01 in one move, but changes proxy and TLS behaviour for remote users.
- **Unverified:** the persistent sherpa websocket server option. The docs fetched showed it with transducer and paraformer models, not the NeMo CTC model this app ships.
- **Options:** send PCM as a typed array (small, measured); feed sherpa a WAV written from raw PCM and drop the ffmpeg hop; prewarm the sidecar; move remote to built-in `fetch`.
- **Proof:** timing before and after on the CPU path with `--replay`; new unit tests for `remote-adapter.js` against a local stub server.
- **Tier:** `S3` build; `stt-engineer` agent fits.

## I — Durable config and privacy

- **Goal:** a crash mid-write never changes the user's engine or loses a key, and dictated text stays out of logs.
- **Findings:** EN-03 no config write is atomic; a torn `engine-state.json` falls through legacy precedence to GPU and persists it; MP-20 same for other configs, plus IPC handlers that reject instead of returning `{success:false}`; EN-10 / MP-19 dictated text written to the always-on log (`local-sidecar-adapter.js:114,125`, `whisper-remote.js:251,393`); UX-10 API key stored as plaintext JSON; BRIDGE #10 ORT wasm still fetched from a CDN (unchanged, still blocked upstream).
- **Files:** `app/stt/engine-state.js`, `engine-manager.js` (persistence), `app/main/main-simple.js` (config IPC), `logger.js`, the two adapters above.
- **Depends on:** A. Shares `engine-manager.js` with B, C, H.
- **Blast radius:** low for atomic writes (temp file + rename; on Windows a rename over an open file can fail, so retry). Medium for the restore rule: changing precedence changes which engine existing users land on.
- **Options:** one `writeJsonAtomic` helper used everywhere; on a corrupt record, keep the last good copy rather than re-deriving from legacy config; log text length instead of text unless `--diag`; `safeStorage` for the API key.
- **Proof:** `test/engine-state.test.js` with truncated and empty files; grep the log after a dictation.
- **Tier:** `S3`, one worker.

## J — Product gaps against the best dictation tools

- **Goal:** close the ease-of-use gap. Source: `raw/S3-ux-polish.md` §4 (competitor facts from one web search; marked there where unverified).
- **Ranked by value for effort:** (1) clear feedback for error, empty and blocked — this is area F; (2) hotkey setting in the UI plus start-at-login (UX-05, UX-18); (3) a non-focus on-screen recording indicator, which also covers the tray icon hiding in the Windows 11 overflow; (4) auto-paste with clipboard restore (UX-13), highest risk: key injection and antivirus; (5) last-N history and a user-initiated update check.
- **Also here:** UX-07 tray click reopening the popup, UX-08 focus stolen at the 9-minute mark, UX-09 welcome window on every launch with a hardcoded version, UX-11 popup size and 7–10 px text, UX-14 a "Debug" button shipping in the popup, UX-16 model naming, UX-17 accessibility, UX-19 tray menu.
- **Files:** `app/renderer/app/PopupApp.tsx`, `components/*.tsx`, `app/main/main-simple.js` (windows, tray, clipboard).
- **Depends on:** F. **Constraints:** local-first, no telemetry, no native modules today (push-to-talk and reliable auto-paste both push against that).
- **Blast radius:** per feature; each is its own decision.
- **Tier:** `S3` build, `ui-designer` agent for the overlay and popup.

## K — Hygiene

- **Goal:** the repo and docs tell the truth.
- **Findings:** HYG §5 root `CLAUDE.md` and `.claude/rules/*.md` describe Electron 28, Faster-Whisper, `whisper_service.py` and WebM recording; the code is Electron 43, sherpa/WebGPU/remote adapters and raw PCM. `BRIDGE.md:209` says 34 tests (313). `_review/` (38 files) and `PLAN.md` ship to `main`. Four IPC channels have no renderer caller (INV table 7). EN-12 lists eight remaining reads of "currently active" state, seven of them the RC-1 shape. `warning-sound.ts` ships six unused variants. A 194 MB `ffmpeg-essentials.zip` and `mvp-sherpa-demo/` sit in this folder.
- **Depends on:** nothing. **Blast radius:** docs only, except removing dead IPC channels (check `test/ipc-contract.test.js`) and the RC-1 items, which belong with whichever area touches that code.
- **Tier:** `S2`.

---

## Open decision

**Installer or portable (area G).** The largest startup win needs the app to stop unpacking itself on every launch. An installer gives that plus start-at-login, a stable path and an update route, and changes how the app is distributed. Staying portable with a reused unpack directory is the smaller step. Nothing else in this document waits on the answer.

## How this scan was run

| Tier | Pass | Raw report |
|---|---|---|
| `H1` | Resource inventory | `raw/H1-resource-inventory.md` |
| `H1` | Build, test and release hygiene | `raw/H1-process-hygiene.md` |
| `S3` | Main process lifecycle | `raw/S3-main-process.md` |
| `S3` | STT engine layer | `raw/S3-stt-engines.md` |
| `S3` | Capture and WebGPU inference | `raw/S3-capture-webgpu.md` |
| `S3` | Polish and perceived speed | `raw/S3-ux-polish.md` |

The `S3` passes refreshed Electron 43, onnxruntime-web, WebGPU and Web Audio behaviour through Context7 and cite it in their reports. Each lists what it tried to prove and refuted, so those are not re-raised. The inventory marks some line numbers as approximate; trust the `S3` reports over it where they overlap.
