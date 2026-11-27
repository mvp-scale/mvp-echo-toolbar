# S3 — Audio capture + WebGPU inference (renderer) — reliability scan

Scope: `CaptureApp.tsx`, `audio/AudioCapture.ts`, `capture-plan.ts`, `single-flight.ts`, `diag.ts`, `tray-flash.ts`,
`audio/*-sound.ts`, `webgpu/*`, plus parakeet.js 1.4.4 and its nested onnxruntime-web 1.24.1 where a claim depends on them.
READ-ONLY. One probe was run from `/tmp/probe-loop/` (outside the repo). Nothing in the repo was changed.
Confidence scale: **Verified** = reproduced by running something; **Tested** = existing test covers it; **Assumed** = reasoned from reading.

Docs consulted (Context7, current): MDN `GPUDevice.destroy()` / `GPUDeviceLostInfo.reason` (only `destroyed` or undefined);
MDN `BaseAudioContext.state` (`suspended | running | closed | interrupted`; `interrupted` = outside interruption such as
laptop lid or another app taking the device); MDN `MediaStreamTrack` `ended` (fires on unplug / permission revoked, NOT on `stop()`) and `mute`;
ONNX Runtime web docs (`env.webgpu.powerPreference` is the only adapter-selection knob and only before the first session;
`env.webgpu.device` readable after session creation); Electron docs (`backgroundThrottling:false` disables timer/rAF throttling;
`autoplayPolicy` defaults to `no-user-gesture-required`). I also read ORT source in `node_modules/parakeet.js/node_modules/onnxruntime-web/lib/wasm`.

## Finding index

| ID | Sev | Title | Conf. |
|---|---|---|---|
| S3-01 | high | Failed init feeds an unbounded `webgpu:model-ready` -> `engine:state` -> re-init loop (the 3-strike bound stops the work, not the loop) | **Verified** |
| S3-02 | high | fp16 is condemned permanently by any failure whose text is not on a transport allow-list; the "self-heal" can never run | Assumed |
| S3-03 | high | A wedged / zero-frame capture engine is never rebuilt; the fallback timer still plays the "talk now" chirp | Assumed |
| S3-04 | medium | Stop path re-derives routing from live `isReady()`; GPU loss or dispose mid-recording silently discards the audio | Assumed |
| S3-05 | medium | A failed or timed-out transcription destroys the recording; fixed 60 s safety timeout is not scaled to length | Assumed |
| S3-06 | medium | Device loss: main keeps saying "ready", no proactive re-init, worker `error` replies never mark the worker unhealthy | Assumed |
| S3-07 | medium | "Gave up after 3" is permanent for the process and has no cooldown; an offline launch kills GPU until restart | Assumed |
| S3-08 | medium | `model:ensure` and `prepareModelCache` awaits have no timeout; `singleFlight` turns a hang into a permanent lock | Assumed |
| S3-09 | medium | Mic loss mid-recording discards everything captured so far; mute is only logged, so it reads as "no speech" | Assumed |
| XB-1 | medium (cross-boundary, main owns) | `prefetchSelectedModel` hard-codes `fp16`; `ensureModel` prunes the other variant -> download ping-pong on non-f16 machines | Assumed |
| S3-10 | low | A model that finishes loading after the user left GPU stays resident (VRAM) for the session; GPU model is resident while idle by design | Assumed |
| S3-11 | low | `ipc.removeListener` through contextBridge likely never matches; StrictMode/dev reload stacks `engine:state` handlers | Assumed |
| S3-12 | low | AudioContext `interrupted` state and `statechange` unhandled; start path only checks `suspended` | Assumed |

Dropped after adversarial re-read (do not re-raise): see section "Refuted / already fixed".

---

## S3-01 — Failed init feeds an unbounded re-init loop  (high, Verified)

**Symptom.** After any init failure the hidden window spins: three attempts in milliseconds, then an endless cheap loop of
`requestAdapter` + `getAppVersion` IPC + `model:ensure` IPC + `console.warn` -> `debug:renderer-log` IPC + `webgpu:model-ready` IPC, and
main re-broadcasts `engine:state` to hidden + popup + welcome windows every cycle. Reads as "app appears frozen / popup janky", CPU/disk churn,
and the 5 MB rotating log (`logger.js:6`, keeps the last half on overflow) is rewritten continuously, evicting the evidence.

**Evidence.**
- `CaptureApp.tsx:228` — the catch block always ends with `reportReadiness();` (sends `webgpu:model-ready`, `false`).
- `engine-state.js applyModelReady` returns `{...state, rev: state.rev + 1}` unconditionally; `engine-manager.js:831-838` calls `_applyState`, which always broadcasts (`engine-manager.js:393-399`, no dedupe).
- `CaptureApp.tsx:265` — `if (state.engine === 'webgpu' && !orchestratorRef.current.isReady()) initWebGpuOrchestrator();` runs on EVERY broadcast, no cooldown (the 15 s cooldown and `initFailRef>=3` exist only on the hotkey path, `:718-724`).
- `inference-orchestrator.ts:131-135` — after 3 failures `initialize()` throws immediately, before `loading=true`, so every loop turn is cheap and `singleFlight` is already released.

**Trigger.** Any 3 consecutive init failures: offline cold start (ORT wasm is fetched from jsdelivr, BRIDGE #10), blocked worker, GPU OOM, device lost during load. The first failure alone chains straight into attempts 2 and 3 because the failure itself causes the next broadcast.

**Probe (reproduces; `/tmp/probe-loop/probe.mjs`).** Real `InferenceOrchestrator` + real `singleFlight` + real `engine-state.applyModelReady`, FakeWorker that always errors, loopback `setImmediate` standing in for IPC.
Run: `node --import <repo>/testkit/register-ts.mjs /tmp/probe-loop/probe.mjs`
Result in 1.5 s: `{"inits":91920,"warns":91920,"ipcModelReady":91920,"rev":91920,"consecutiveFailures":3}`.
`consecutiveFailures` pegs at 3 (the resource bound holds) while the loop never stops. Real IPC is slower than `setImmediate`, so the real rate is lower, but nothing bounds it.

**Fix (smallest first).**
1. Renderer: remember the last value sent and only invoke `webgpu:model-ready` when it CHANGES (`lastReportedReady` ref in `reportReadiness`). A repeated `false` is then a no-op and the loop dies at the first repeated failure.
2. Main: make `applyModelReady` return the SAME state object when `status` already equals the target and `progress` is already null; have `_applyState` skip broadcast on identical state.
3. Structural: put the cooldown/strike gate in the `applyEngineState` call site too, or better, a `shouldAttemptInit()` owned by the orchestrator (cooldown + strikes) and used by all three call sites. This also gives S3-07 a home.

**Blast radius.** (1) is renderer-local; risk is a stale "ready" claim if a report is skipped wrongly — reset the memo on `dispose`. (2) touches `engine-state.js`/`engine-manager.js` (other reviewer's area) and `test/engine-state.test.js` expectations about `rev`. (3) touches all three init call sites.

**Prove.** Convert the probe to `test/init-loop.test.mjs`: assert `inits` stays <= 4 over 500 ms after failures. Today it fails (91 920). Then a `--diag` run with the network off at launch; the log should show 3 warn lines, not thousands.

---

## S3-02 — fp16 condemned permanently by any non-transport failure  (high, Assumed)

**Symptom.** One transient GPU hiccup at launch and the machine silently moves to fp32 forever: 2.36 GB re-download, the 1.18 GB fp16 file is pruned off disk, VRAM use doubles (4 GB card: 29% -> 58%).

**Evidence.**
- `CaptureApp.tsx:215-217` — `const isTransport = /fetch|network|CORS|ERR_|timed out|sent nothing/i.test(msg); if (encoderQuant === 'fp16' && !isTransport) localStorage.setItem(FP16_FAILED_KEY,'1')`. This is a block-list of transport words; EVERYTHING else is read as "this GPU cannot run fp16". It is BRIDGE lesson #2 ("a transport error is never a verdict about capability") applied in the wrong direction: the verdict is inferred from the ABSENCE of transport words.
- Non-transport failures that say nothing about fp16: `Initialization cancelled` / `Inference worker torn down` (any dispose during init; in dev React StrictMode's mount->cleanup->mount does exactly this: `CaptureApp.tsx:309` disposes during the first init), `WebGPU device lost`, `Inference worker error: ...`, ORT `Failed to get GPU adapter` (transient), GPU OOM because another app holds VRAM, `Out of memory` in the worker.
- Self-heal is unreachable: `CaptureApp.tsx:190` clears the marker only `if (encoderQuant === 'fp16')` succeeds, but once the marker is set `encoderQuant` is forced to fp32 (`:147`), so fp16 is never attempted again. The comment at `:188-189` ("a one-off failure ... is not remembered forever") is false as written.
- Destructive tail: `model-store.js:219` `pruneOtherVariants(variant)` deletes the other variant after a successful ensure.

**Fix.** (a) Allow-list the capability verdict: only condemn on messages that positively name the shader/feature (`/f16|float16|shader|WGSL|compile|pipeline|unsupported/i`), everything else is "unknown" and keeps fp16. (b) Make a condemnation expire (store a timestamp; retry fp16 after e.g. 7 days or after an app/ORT version change) so the clear path is reachable. (c) Differential check before condemning: after an fp16 failure, a one-session fp32 success proves capability, not a transient — but that costs a 2.4 GB download, so prefer (a)+(b).
**Blast radius.** `CaptureApp.tsx` catch block only; `localStorage` key format (read old `'1'` as "legacy, expire now"). Risk: a real f16 compile failure now retries once more before settling.
**Prove.** Extract `classifyInitFailure(msg)` to a pure module; table test over the strings above (all must be `unknown`, only compile strings `capability`). Add a test that a stored marker older than N days is ignored.

---

## S3-03 — A wedged / zero-frame capture engine is never rebuilt  (high, Assumed)

**Symptom.** After sleep/resume, an output-device change, or an audio-service restart, recordings come back `∅ no audio captured` (or silent) press after press until the app is restarted. The user also hears the "talk now" chirp every time, so it feels like it is recording.

**Evidence.**
- Engine is persistent and reused on any state != `closed` (`AudioCapture.ts:270`). `teardownRawEngine()` (`:485`) has NO caller (`grep` confirms) and nothing listens to `statechange` on `rawContext` (`grep statechange` -> none).
- Zero-frame result is only logged: `CaptureApp.tsx:600-604` (`pcm.length===0` -> `ilog('∅ no audio captured')`, tray ready). All-silent result (frames flow, peak~0) is also only logged (`:542-545` explicitly removed any gate).
- The fallback timer fires the cue unconditionally: `AudioCapture.ts:561-564` `fireCaptureReady('timeout')` does not check `workletMsgCount > 0`, `track.muted` or `rawContext.state`. 150 ms warm / 2 s cold, so a dead pipeline still says "go".
- `AudioCapture.ts:23-27` comments describe the exact failure ("running but silent capture") that the persistent engine was built to avoid; the recovery for when it happens anyway does not exist. `cleanup()`'s comment mentions "silent-capture recovery" but no caller implements it.
- Start only handles `suspended`: `:525` `if (ctx.state === 'suspended') await ctx.resume()`. MDN lists `interrupted` (lid close, another app taking the device); a context in that state is not resumed and `getUserMedia` proceeds into a dead graph.

**Trigger.** Windows sleep/resume with a Bluetooth or USB device re-enumerating, default render device change, `Audiosrv` restart, exclusive-mode app grabbing the device. (Reproduction on Windows only; not reproducible on this Linux box. Treat as Assumed until the log shows `msgs=0` on a real machine; `diag.msgs` already records it.)

**Fix (smallest first).**
1. In `startRawRecording`, resume when `state !== 'running'` (covers `interrupted`); add `ctx.onstatechange` logging via `sendDiag`.
2. In the fallback-timer callback: if `workletMsgCount === 0` (no quanta at all) call a new `onCaptureStalled()` instead of the chirp; CaptureApp plays the warning cue + error flash and calls `teardownRawEngine()` so the NEXT press rebuilds. Same for a finished recording with `msgs===0`.
3. Structural: on a stalled start, auto-rebuild once and retry within the same press (cold gate then applies), bounded to one retry.
**Blast radius.** `AudioCapture.ts` start/stop + one new callback in `CaptureApp.tsx`; a rebuilt engine is "cold" so the next start pays ~0.3-2 s. Risk: a quiet room reaching the 2 s fallback has `msgs>0`, so it is unaffected by (2).
**Prove.** Unit: `test/audio-capture.test.mjs` already stubs the class; add "fallback with zero worklet messages does not fire onCaptureReady". Probe on Windows: with `--diag`, put the machine to sleep mid-session, wake, press the hotkey; expect `msgs=0` on the old code and a rebuild on the new.

---

## S3-04 — Stop path routes on live `isReady()`; audio silently lost  (medium, Assumed)

**Symptom.** User dictates for 30 s; the GPU is lost or main sends `webgpu:dispose-orchestrator` (user flips engine in Settings) during the recording; on stop nothing is transcribed, tray goes straight to ready, no cue, no clipboard.

**Evidence.** `CaptureApp.tsx:527` `if (wasRawPcm && orchestratorRef.current.isReady()) {...} else { STANDARD PATH }`. The plan is frozen at start (`capturePlanRef`), but stop re-reads live readiness (the exact "decide twice" bug `capture-plan.ts` was written to kill). In the else branch `audioCapture.stopRecording()` finds no `mediaRecorder` (`AudioCapture.ts:236-241`), calls `cleanup()` — which also tears the raw engine down and drops `pcmChunks` — and resolves an empty buffer; `:645-647` then sets tray ready. `webgpu:dispose-orchestrator` is honoured whenever `!isLoading()` (`:372-377`), including mid-recording.

**Fix.** Branch on `wasRawPcm` only. If raw and the orchestrator is not ready: still call `stopRawRecording()`, keep the PCM (see S3-05), warn + error flash, kick re-init, and offer retry. Also ignore `webgpu:dispose-orchestrator` while `isRecordingRef || isProcessingRef`.
**Blast radius.** `performStop` branches; the dispose handler. **Prove.** Extract `performStop` routing to a pure function (like `planCapture`) and test `(wasRawPcm=true, ready=false)` never selects the webm branch.

---

## S3-05 — A failed or timed-out transcription destroys the recording  (medium, Assumed)

**Symptom.** Long dictation on the weaker GPU: audio vanishes after exactly 60 s, the worker is killed and the model reloads (3.7 s load + warm-up). Same loss on device lost / worker error mid-transcribe.

**Evidence.**
- Fixed `setTimeout(..., 60000)` `CaptureApp.tsx:519-524`, not scaled to audio length. Recording cap is 590 s; BRIDGE speed on the XPS is 12.6x => 590/12.6 = 46.8 s of pure inference plus stop/trim/clipboard, so a 9:50 recording has ~13 s margin and a thermal-throttled laptop will exceed it. At 8x it is certain (73.8 s).
- Orchestrator `transcribe` timeout 120 s (`inference-orchestrator.ts:261`) is not the binding limit; the 60 s one wins.
- The PCM is only persisted when `--diag` is on (`diag.ts:82-86`, `saveDiagAudio` also runs only after a successful transcribe). On any rejection (`:649-656`) the Float32Array is dropped.
- The long-audio path posts no progress (`long_audio.js` has no progress/abort hook), so the orchestrator cannot distinguish "slow" from "hung".

**Fix (smallest first).** (1) `safetyMs = max(60_000, 30_000 + duration_s * 1000 / 8)` computed from `pcm.length` once known (set the timer after `stopRawRecording`, not before). (2) Hold the last PCM in a ref until the clipboard write succeeds; on failure allow one automatic re-transcribe after re-init (bounded 1). (3) Structural: have the worker post a progress message per 30 s window and use the existing stall-timer idea (`sendMessage` arm) instead of a wall-clock cap.
**Blast radius.** `performStop` timers/refs; worker message protocol for (3). Memory: retaining one PCM <= 38 MB. Privacy: in-memory only (project rule: no audio temp files left behind).
**Prove.** Unit: timeout function table (60 s, 5 min, 10 min at 8x/12.6x). Windows: `--replay=<10-min.wav>` on the XPS, expect success after (1). Memory numbers (node, approximate): 590 s recording = 73 750 quanta, ~72 MB of chunk backings + 36 MB concat; trim copy adds 36 MB; peak ~190 MB, released after the transcribe. No leak.

---

## S3-06 — Device-loss recovery is reactive and incomplete  (medium, Assumed)

**Symptom.** After a GPU reset the first hotkey press shows "GPU model still loading" and records nothing; the popup/tray still say Ready until then.

**Evidence.**
- `inference-orchestrator.ts:172-180` device-lost -> `disposeSync()`; no callback to CaptureApp, so `reportReadiness()` is never called (also not after the 60 s `abort()` path, `CaptureApp.tsx:519-524`). Main keeps `status:'ready'` (stale), exactly raw/04 P2 "main readiness goes stale" — STILL OPEN.
- Recovery starts only on the next press (`CaptureApp.tsx:713-725`), and that press is then blocked by `planCapture` (`capture-plan.ts:94`) -> a dropped press plus a 4-20 s reload.
- A worker `error` reply to a transcribe leaves `modelReady=true` (`transcribe()` never touches state): if ORT's own device dies without the app's watch device noticing, every later transcription fails and the app never re-inits.
- The watch device is a second device (`inference-worker.ts:139-140`), not ORT's. `model.ort.env.webgpu.device` (public: `ParakeetModel.ort`, set at `parakeet.js:66`; ORT pins `env.webgpu.device` after session creation) is the real one and would remove the extra `requestAdapter`/`requestDevice` at every init.
- NOTE: raw/04's "different adapter" worry is REFUTED. ORT 1.24.1 ignores the per-EP `powerPreference:'high-performance'` that parakeet passes (`wasm-core-impl.ts:116-124` reads only `env.webgpu.powerPreference`, default `undefined`), so ORT and the watch device both call `requestAdapter()` with no preference and resolve the same adapter. The corollary: hybrid-GPU selection depends entirely on the Windows per-app GPU preference; parakeet's "high-performance" is dead code. Fixing needs `ort.env.webgpu.powerPreference` set before first session (same ownership blocker as #10).

**Fix.** (1) Orchestrator takes an `onLost(reason)` callback; CaptureApp calls `reportReadiness()` and `initWebGpuOrchestrator()` (through the S3-01 gate) immediately. (2) After N=2 consecutive transcribe `error` replies, treat the worker as unhealthy: `disposeSync()` + re-init. (3) Watch `model.ort.env.webgpu.device.lost` instead of a second device.
**Blast radius.** orchestrator + CaptureApp wiring; `inference-worker.ts` init tail. **Prove.** Extend `orchestrator.test.mjs` ("device-lost while ready calls onLost once"; "two consecutive transcribe errors tear down"). Windows: `Disable-PnpDevice` on the GPU or `dxcap`-style TDR (`dxgkrnl` `TdrDelay` registry + long shader) while idle, expect auto-reload without a press.

---

## S3-07 — "Gave up after 3" is permanent and has no cooldown  (medium, Assumed)

**Evidence.** `inference-orchestrator.ts:131-135` message says "until the app restarts or the selection changes", but there is no reset method and nothing calls one (`grep consecutiveFailures` shows no other writer); the only reset is a SUCCESS, which cannot happen once initialize() refuses. Failures at launch are fast when offline (ORT wasm CDN fetch fails immediately, BRIDGE #10), so S3-01 burns the three strikes in milliseconds, before Wi-Fi is up. The user sees the permanent `loading` read (#12). A clean fix has to coordinate with #12 (a `failed` status) which is out of scope here.
**Fix.** Time-based strike decay (strikes count only inside a 60 s window; after 5 min the budget refills) and reset on `engine:state` where `modelId` or `engine` changes; hotkey press after 15 s cooldown always allowed one attempt.
**Prove.** Extend `orchestrator.test.mjs` with an injected clock.

---

## S3-08 — Awaits with no timeout turn into permanent locks  (medium, Assumed)

**Evidence.** `CaptureApp.tsx:178` `await ipc.invoke('model:ensure', ...)` and `inference-orchestrator.ts:157` `await prepareModelCache()` run BEFORE the worker exists, so `sendMessage`'s stall timer does not cover them. `singleFlight` (`single-flight.ts:34-46`) then drops every later caller while the first is pending, including the hotkey path, so one hung await disables GPU init for the process lifetime. `model:ensure` is bounded only by main's downloader, and `grep -nE "timeout|stall|AbortController|signal" app/main/model-store.js app/main/model-downloader.js` finds NOTHING: a TCP stall mid-1.2 GB download has no read timeout. `prepareModelCache` awaits `navigator.storage.persist()` and an IDB `clear()` with no bound either (IDB can hang when another connection blocks `versionchange`). This is the main reviewer's file; the renderer-side guard is mine.
**Fix.** Renderer: `Promise.race` both with a stall-style timeout that rearms on download-progress ticks (main already reports them). Main: byte-progress stall timeout in the downloader (cross-ref).
**Prove.** Fake `invoke` that never resolves, assert `initialize` settles and `singleFlight` is released.

---

## S3-09 — Mic loss / mute mid-recording  (medium, Assumed)

**Evidence.** Headset unplugged or permission revoked mid-recording -> `track.onended` (MDN: fires for unplug and permission revoke, not for `stop()`) -> `onCaptureLost` -> `CaptureApp.tsx:674-683` calls `resetState`, discarding ALL PCM captured so far (a 4-minute dictation is lost at minute 4:30). `onmute` (`AudioCapture.ts:385`) only calls `onTrackEvent`, which logs only under `--diag`; a Windows privacy toggle or headset mute button leaves the recording running on silence and the user sees `∅ no speech`.
**Fix.** (1) On capture-lost with > ~2 s of audio: stop normally, transcribe what exists, flash warning, say "recording ended early (mic disconnected)". (2) Accumulate muted milliseconds per recording; at stop, if muted > 20% of duration play the warning cue and ilog `mic was muted` instead of `no speech`.
**Blast radius.** `onCaptureLost`, `performStop`, one counter in AudioCapture. **Prove.** Unit with a fake track; manual: unplug USB mic at 10 s.

---

## XB-1 — Main prefetch hard-codes fp16; prune ping-pong  (medium, cross-boundary, Assumed)

`main-simple.js:663` `const variant = 'fp16'` (no capability knowledge in main) and `model-store.js:219` prunes every other variant when a variant completes. On a machine that cannot run fp16 (or has the S3-02 marker), launch N: renderer ensures fp32 (2.4 GB) and prunes fp16; launch N+1: prefetch sees fp16 incomplete, downloads 1.2 GB, completes, prunes the fp32 files the renderer just loaded; the renderer re-downloads fp32 next launch. Net: ~3.6 GB per launch, concurrent writers in one directory. Population = GPUs without `shader-f16` (older NVIDIA/Intel). Not run; code read at both ends. Fix: have the renderer report its chosen variant to main (one IPC, `engine:state`-adjacent) and prefetch only that, or skip prefetch until the renderer has probed. Owner: main reviewer; flagged here because the capability decision lives in `CaptureApp.tsx:138-151`.

---

## S3-10 — GPU model resident while idle / after leaving GPU  (low, Assumed)

- By design the loaded model stays resident for the whole session (BRIDGE: fine on the 3090; ~1.2 GB fp16 on a 4 GB card). `worker.terminate()` is the only release; `session.release()` is never called (parakeet never calls it, `grep release` in `parakeet.js` empty) and whether Chromium frees the GPU allocations promptly on terminate was never measured (`_review/vram-timeline.ps1` exists, no recorded result). Option, not a fix: an idle unload (e.g. 20 min no recording AND engine tab not focused) costs one 3.7 s reload; only worth it if VRAM contention with games/other apps is a reported symptom.
- Real bug (small): the dispose-while-loading guard (`CaptureApp.tsx:372-376`) correctly keeps the download alive, but when it completes nothing re-checks the selection, so the worker (~1.2-2.5 GB) stays resident while the user is on the CPU engine. Fix: at the end of `initWebGpuOrchestrator`, if `engineStateRef.current?.engine !== 'webgpu'` call `dispose()` + `reportReadiness()`.

---

## S3-11 — contextBridge `removeListener`  (low, Assumed)

`preload.js:140-145` `removeListener(channel, callback)` forwards a function that has crossed contextBridge; the proxy seen at `on()` and at `removeListener()` is not guaranteed to be the same object, so the removal can silently not match. Impact is dev only: React StrictMode (`main.tsx:11`) mounts the effect twice and `engine:state` handlers stack (idempotent, so harmless); production mounts once. The channel-specific `removeAllListeners` helpers used elsewhere do work. Fix: return an unsubscribe from `on()` like the other channels.

---

## S3-12 — AudioContext `interrupted` / `statechange`  (low, Assumed)

Covered by S3-03(1). Per MDN, `interrupted` exists as a distinct state; the code tests only `=== 'suspended'`. Chromium's use of it varies; the fix (`!== 'running'`) is free.

---

## Answers to the eight questions

**1. Capture lifecycle.** Raw-PCM path: one persistent `AudioContext` (16 kHz) + worklet module + keep-alive source + zero-gain sink live for the process (`ensureRawEngine`); per recording a `MediaStreamAudioSourceNode` + `AudioWorkletNode` are created and disconnected on stop (`stopRawRecording:639-641`); context is `suspend()`ed between recordings; mic stream is kept warm for `idleReleaseMs` (default 30 s, min 5 s, configurable; 'release-each' stops tracks at once). Release on every path: success -> stop disconnects nodes, tracks released by idle/each timer; error/start-fail/watchdog/capture-lost/unmount -> `cleanup()` closes tracks, nodes, keep-alive and context (`:716-772`); `beforeunload` -> `cleanup()`. Re-entry is blocked by `isStartingRef/isProcessingRef`; a watchdog-orphaned late start is torn down in `.finally` (`CaptureApp.tsx:799`). Gaps: S3-03, S3-04 (cleanup drops PCM). WebM path (non-GPU engines) creates a fresh stream+context per recording and `cleanup()`s on stop; fine.
Privacy/battery: default keep-ready keeps the OS mic indicator on for 30 s after each use and holds a Bluetooth headset in the call (HFP) profile for those 30 s (music quality drops). 'release-each' avoids both at the price of the cold path.
Start latency parts: cold = `getUserMedia` (OS device open, 0.1-2 s, Bluetooth profile switch 1-3 s) + context resume (~10-50 ms) + 250 ms of contiguous above-floor audio (`READY_SECONDS_COLD`) or 2 s fallback; warm = ~50 ms gate or 150 ms fallback; first ever use adds `new AudioContext` + `addModule` (tens of ms). The cue itself opens a NEW AudioContext per chirp (`start-sound.ts:11`, also completion/warning) — another output stream open (~tens of ms), closed `onended`; harmless unless the output device is gone. Options, smallest first: play cues on the already-running `rawContext` (saves one output-stream open per cue); longer or per-user `idleReleaseMs` (privacy trade, config already exists); there is no keydown for a toggle shortcut so pre-roll-on-keydown is not available; a rolling pre-roll buffer would require a permanently hot mic (rejected on privacy). No filter/AGC proposals (settled).

**2. Device events.** Default mic changes while idle-warm -> `devicechange` -> release (`requestMicRelease`), fine. During a recording -> release deferred to stop (tested: `audio-capture.test.mjs:42-90`). Active track `ended` (unplug, permission revoke, device disabled) mid-recording -> `onCaptureLost` -> abort + warning cue (but discards audio, S3-09). `ended` while idle-warm -> detected at next start via `readyState !== 'live'` (`:333-340`) and re-acquired; fine. `mute` -> logged only (S3-09). Permission revoked at the OS level -> `ended` (MDN) handled the same; `getUserMedia` rejection -> start `.catch` -> error flash (user sees red tray, no text reason). Sleep/resume and AudioContext auto-suspend/`interrupted`: the persistent context is the one that can stay broken until restart (S3-03, S3-12). A 25 s start watchdog is the only bound on `resume()`/`getUserMedia`/`addModule` hanging (`CaptureApp.tsx:776-781`); during those 25 s a second press is ignored as "busy" with no feedback, and the tray shows recording the whole time.

**3. Long recordings.** Chunks are per-128-sample quanta (`AudioCapture.ts:538-549`); worklet transfers each quantum's buffer (no clone); main-thread handler computes RMS each message. 600 s cap enforced by a 1 s `setInterval` counting ticks, auto-stop at 590 s (`CaptureApp.tsx:28-30,473`), no cap inside `AudioCapture`. Measured by simulation in node: 73 750 quanta ~ 86 MB held (2x payload due to per-buffer overhead), concat 36 MB, trim 36 MB, peak ~190 MB at 10 min, freed afterwards; 10 min = 38 MB final PCM; 30/60 min are unreachable because of the cap (if the interval is ever stalled the cap stops working; use wall-clock `Date.now()` for the cap — cheap, low risk, not filed as a finding because `backgroundThrottling:false` is set). Trip to worker is a TRANSFER (`transcribe()` `:262`), so the 38.4 MB is not copied; the pre-existing raw/08 P1 is fixed. One benign edge: `trimSilence` returns the same array for sub-0.3 s clips, so the transfer detaches `pcm` and a later empty-result retry sends an empty array — harmless because that audio is silence. WASM linear memory and ORT's buffer free-list only grow within a worker lifetime (raw/11); bounded by 30 s windows; the 60 s abort recycles it.

**4. Worker + GPU lifecycle.** Created once per successful init, torn down on any failure (`disposeSync`), with `error`/`messageerror`/`device-lost` listeners each guarded by `this.worker !== created`. Timeouts: init = 180 s of SILENCE (re-armed on every progress tick, tested), transcribe = 120 s flat, dispose = fire-and-forget (the `dispose` postMessage then `terminate()` means the worker-side `dispose()` never runs, raw/04 P3, harmless). `pending` is a single slot: two concurrent requests would cross replies; only reachable via `--replay` racing a live recording (dev tool, not filed). Single-flight correct at call-site level (`CaptureApp.tsx:121`); S3-01 shows the loop around it. Device lost: S3-06. VRAM: resident idle (S3-10); per-transcription tensors are disposed inside parakeet (verified `dispose()` calls at `parakeet.js:328-353,693-694,734,891`), only ORT's GPU buffer free-list grows. Re-init storms: bounded work (3), unbounded loop (S3-01).

**5. Hangs / stuck flags.** All flags (`isRecording/isProcessing/isStarting`) have resets: start `.finally`, performStop `finally`, 25 s start watchdog, 60 s safety timeout, `resetState` safety valve; generation counter prevents stale clobber. Remaining unbounded awaits: S3-08. A press during processing (up to 60 s) is ignored with no visible feedback (console.log is silent without `--diag`); tray stays on "processing", acceptable but could flash. Throttling: capture window is created with `backgroundThrottling:false` (`main-simple.js:389`; Electron docs: disables timer/rAF throttling for the page); idle-release (30 s), start watchdog (25 s), safety timeout (60 s), countdown (1 s) and the 150 ms capture-ready fallback all rely on that. Not proven by any test over hours-hidden; a drift probe (log `setInterval` jitter under `--diag` after 1 h idle) would settle it. Autoplay: Electron default is `no-user-gesture-required`, so cue contexts start `running`.

**6. Model cache / download (renderer).** Disk store + loopback is the default; IndexedDB is only the hub fallback (`urls` undefined). `prepareModelCache` keys on model+variant (`CACHE_KEYS`), wipes IDB only when the stored `model:` key differs, does not advance the key on a failed clear, requests persistence (`persistent-storage` auto-granted `main-simple.js:731`). Hub fallback caveats: `hub.js` buffers each file as chunks then a Blob (fp32 = 2.3 GB of JS heap plus ORT copy; no resume — any worker kill restarts at 0), and partial downloads are not resumable, so the dispose-ignored-while-loading rule exists. Errors surface as `console.warn` -> debug log only; UI collapses them to `loading` (#12, known). S3-02/XB-1 are the variant-keying hazards.

**7. Start-up cost.** At mount (`CaptureApp.tsx:236-311`): `engine:get-state` -> if `webgpu`: `requestAdapter` -> `getAppVersion` -> `model:ensure` -> `prepareModelCache` -> new Worker (51 KB chunk + 402 KB ORT chunk) -> `fromUrls`: dynamic import ORT, CDN fetch of the 24.9 MB jsep wasm (BRIDGE #10; `dist` also carries a 24.9 MB copy that is not used at runtime), `InferenceSession.create` (~3.65 s measured, BRIDGE), second `requestAdapter+requestDevice` for the watch device, 1 s-silence warm-up (shader compile). Everything is lazy except that chain; the hotkey is registered in main only after `did-finish-load` + engine init (`STARTUP-REGRESSION-REPORT.md` finding B, still current). Nothing is measured per stage, so ranking is by mechanism, not stopwatch:
1. #10 `wasmPaths`: removes a 24.9 MB network fetch from every cold start and the offline failure that triggers S3-01/S3-07 (known; highest reliability value).
2. S3-06(3): drop the second device (saves one adapter+device round trip per init; also fixes the proxy-device weakness).
3. Create the worker before `model:ensure` resolves and post `init` after (hides worker script + ORT parse behind the disk check).
4. Parallelise `requestAdapter` / `getAppVersion` / `prepareModelCache`. Each is small.
5. Per-stage `performance.now()` log lines (the report's own probe, still not done) so 1-4 can be ranked by data.
After resume nothing reloads: the model is resident; the first press is cold mic (`idleReleaseMs` elapsed) -> cold gate.

**8. React correctness.** No state at all (refs only), so no stale-closure bugs; handlers read refs. `initWebGpuOrchestrator` is `useCallback(singleFlight(...), [])`, stable, so effects 1 and 2 do not re-run. Effects have cleanups (listeners, console wrappers restored, timers cleared), except the handler-local `safetyTimeout`/`startWatchdog` timers which are not cleared on unmount (dev/HMR only). `useRef(new X())` allocates a throwaway instance on each render; the component renders once, so harmless. StrictMode (dev only) mounts twice: `orchestrator.dispose()` in effect-1 cleanup cancels the first init and, via S3-02, can set the fp16 marker in dev; plus S3-11.

---

## Refuted / already fixed (checked against current code, not re-raised)

- raw/03 P0 `devicechange` kills live stream: fixed (`requestMicRelease` defers; tested `audio-capture.test.mjs`).
- raw/08 P1 PCM structured-cloned to worker: fixed, `transcribe()` transfers.
- raw/08 P0 dead failure counter / 15-min wedge: fixed (rethrow + `pending` settle, tested). Residual loop = S3-01.
- raw/04 P2 loss-watch device on a different adapter: REFUTED, see S3-06 (ORT also uses unspecified preference).
- raw/03 P2 `ensureRawEngine` half-init after `addModule` failure: recovered, the start `.catch` calls `cleanup()` which closes and clears `rawContext` (`CaptureApp.tsx:789`).
- Suspend-fire-and-forget racing the next start: not reachable, `isProcessingRef` blocks the next press and `suspend()` settles in ms.
- Devicechange racing the start between `ensureMicStream` and node creation: no await in between (`:528-553` is synchronous after the stream is acquired).
- Orchestrator single `pending` slot with concurrent requests: only the `--replay` dev path can overlap.
- raw/14 P2 worklet drops empty-input quanta without a gap marker: `inputs[0][0]` is absent only when the node is unconnected; a muted/ended source still delivers zero-filled quanta, so no timeline compression in practice. Left as is.
