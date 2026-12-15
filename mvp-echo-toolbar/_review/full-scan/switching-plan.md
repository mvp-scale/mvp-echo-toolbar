# Switching plan: one click = one main-process operation that ends "ready" or "reason"

2026-12-15 · planning only, no app code changed · V = verified by me (code, log or binary), A = assumption to probe.

**Bottom line.** The picker fails for three structural reasons, plus one concrete CPU bug:
- **Commit before proof.** A click is committed and persisted before anything shows the model can run.
- **Failures are swallowed.** Engine-side failures come back as `success` with a `warning`.
- **The renderer owns the install-then-switch chain.**
- **The CPU bug.** Fluid Pro CPU crashes because sherpa runs with its working directory set to its own folder, so ONNX Runtime cannot find the `.data` sidecars. The files are on disk.

The fix keeps the registry, installer, store, adapters and GPU worker. It adds one main-process selection controller: download, verify, then a **load proof**, and only then commit. The previous model keeps serving the whole time. Failures leave it active and put the reason on the row.

---

## 1. Root causes (ranked by likelihood on the maintainer's machine)

| # | Rows hit | What the user sees | Mechanism (file:line) | V/A | Likelihood |
|---|---|---|---|---|---|
| R1 | local-fluid-speech-pro (the only CPU row with `sidecarOf` files) | Selected fine. Every dictation fails with `0xc0000409 … file_size … "encoder-model.int8.onnx.data"` | **Files are present.** Spawning requires `isModelDownloaded`, which checks every file, sidecars included, at its exact size (local-sidecar-adapter.js:158, local-model-manager.js:171-183). **Where the lookup goes wrong.** sherpa is spawned with `cwd: binDir` (sherpa-process.js:121,127). sherpa 1.12.23 never sets ORT's `session.model_external_initializers_file_folder_path`: the string is absent from the exe and c-api dll but present in onnxruntime.dll 1.23.2. So ORT resolves the graph's relative `location` against the process working directory, which is `sherpa-onnx-bin\`. The store comment assumed "a graph names its weight file relative to itself" (model-registry.js:196-201). | V (log + code + binary strings). The buffer-load mechanism is A-strong. | Certain |
| R2 | Every CPU row, every server row | The radio moves and the choice is persisted. Nothing says the model cannot run, and a restart keeps the broken choice. | `switchModel` commits and saves before any engine work (engine-manager.js:750-751). The CPU "switch" checks only that files exist (local-sidecar-adapter.js:242-251). The engine record has no ready/failed state for CPU: `applyModelReady` and `applyModelFailed` are webgpu-only (engine-state.js:233, 252). | V | Certain |
| R3 | CPU rows with a record but incomplete files; server rows (endpoint down or model refused) | The row looks selected and the reason only reaches `console.warn` | `catch → {success:true, warning}` (engine-manager.js:785-788). The renderer moves the radio and only warns (SettingsPanel.tsx:137-142). | V | High (server), Medium (CPU) |
| R4 | Any failed CPU model, e.g. Fluid | "Can't get back out": Retry fails again after switching away | A kept recording carries its frozen plan, so Retry still goes to Fluid (recording-job.ts:6, 173; CaptureApp.tsx:900-928). The log shows "twice (retry)". The failed sherpa spawn itself leaves no process behind. The persisted state does name Fluid: engine-state.json (engine-manager.js:751) and local-sidecar-config.json (local-sidecar-adapter.js:250). | V | Certain (given the log) |
| R5 | GPU→GPU (Fluid GPU, Phonon GPU) | A failed new model leaves no GPU model loaded. Every dictation is refused, and the next launch retries the failing load | The old model is disposed before the new one loads (CaptureApp.tsx:301-310). The record already names the new model. `planCapture` blocks while it is not ready (capture-plan.ts:80-124). Nothing restores the previous model. The gate retries 3 times (deadlines.ts:15), and each attempt re-reads 1.2-2.7 GB. | V | High if R7/R8 hold |
| R6 | Not-installed GPU rows (1.2-2.7 GB downloads) | The download finishes but the model is never selected | The "download then select" intent lives in a component ref (SettingsPanel.tsx:86, 179, 229). It is dropped when the panel unmounts: Settings collapsed (PopupApp.tsx:258) or the `aliveRef` early returns (SettingsPanel.tsx:216). | V | Medium |
| R7 | webgpu-fluid-speech-pro | The load fails or the renderer runs out of memory | Facts: the fp32 encoder has 2,594,971,648 B of external data. ORT-web's wasm heap is capped at 4 GB (ORT docs, Context7). `minVramMB: 8192` is only displayed, never enforced (model-catalog-view.ts:151). parakeet.js hardcodes `predHidden=640`, `predLayers=2` (parakeet.js:81-82) and `nMels` defaults to 128 (parakeet.js:244). The external-data path is `filenames.encoder + '.data'` (parakeet.js:206-218), matching the registry names (V). Unknown: whether it fits in memory, and whether the graph's `location` equals that name. Downloading the parts whole from Hugging Face is fine (model-store.js:183, V). | A | Medium-High |
| R8 | webgpu-phonon-2.5-en | The load or warmup fails | A community fp16 export that targets ORT-web 1.30 (registry note). The app runs parakeet.js 1.4.4 on ORT 1.24.1. The decoder dimensions are hardcoded as in R7. | A | Medium |
| R9 | webgpu-phonon-2.5-en on a GPU without f16, or after the fp16 verdict flips | "Not installed. Install it from Settings." on a row that shows installed. Install re-fetches fp16, so it loops | `ensure('fp32')` finds the fp32 variant but has no record for it (model-ipc.js:696-716). The picker installs `entry.variant`, which is fp16 (SettingsPanel.tsx:214). | V | Low on the 3090; Medium elsewhere |
| R10 | local-fluid-speech-pro, once R1 is fixed | The next crash is the same 0xc0000409 at `Creating recognizer` | sherpa's NeMo transducer reads `vocab_size`, `pred_rnn_layers`, `pred_hidden`, `normalize_type`, `subsampling_factor` (and `is_tdt` on newer builds) from the encoder metadata (sherpa docs, Context7). The FluidVoice export may not carry them. The registry also warns that v3-derived int8 can drop speech (#4509). The log does show the flags were accepted: sherpa reached ORT session init. | A | Medium |
| R11 | Any row after a quick A→B double click | The radio shows A while the engine is on B | A late reply from the superseded switch still sets the radio (SettingsPanel.tsx:137-141 ignores `superseded`). The effect keyed on `engineModelId` (205) does not fire again. | V | Low-Medium |
| R12 | A broken but selected CPU row | Clicking it again does nothing | `handleSelect` retries only on live status `failed`, which CPU never reaches (SettingsPanel.tsx:269-272). | V | Low |

**Not causes (checked):**
- The bundled 110m resolves in the packaged exe through `extraResources` (package.json:78-87; local-model-manager.js:80-88) (V).
- Re-selecting the GPU model after a CPU failure does re-init: `webgpu:init-orchestrator` → `initGate.init` (CaptureApp.tsx:473-477; init-wiring.ts:40-45). No blocking path was found (A). The several seconds of "GPU model still loading" refusals can still look stuck.
- The 7 `unavailable` rows are refused before anything changes, with their reason (engine-manager.js:720-725; model-catalog-view.ts:277-281) (V, correct).

**Per row, today:**

| Row | Status | Click → outcome today |
|---|---|---|
| local-fast | ready, bundled | Works (V) |
| webgpu-parakeet-0.6b | ready | Works (V, from the log: `t_load ok`, real dictations) |
| local-fluid-speech-pro | experimental | Download OK → selected → **every dictation crashes** (R1, R2, R4); R10 is next |
| webgpu-fluid-speech-pro | experimental | Download OK (V). Load unproven (R7). On failure: no GPU, refused, sticky (R5) |
| webgpu-phonon-2.5-en | experimental | Download OK (V). Load unproven (R8). R5 and R9 apply |
| 7 unavailable rows | unavailable | Refused with a red reason (V, correct) |
| Server rows | — | Selected even when unreachable; only a console warning (R3) |

**Answer on 0xc0000409.**
- **What the code means.** It is `STATUS_STACK_BUFFER_OVERRUN`, which is how MSVC `abort()`/`__fastfail` report an uncaught exception. It is not specific to a missing file: a bad graph, missing metadata or a wrong model type ends the same way. Only the stderr tail tells them apart.
- **Sidecars and the launch check.** Every external-data file already is in every presence check: the installer file list, `isModelDownloaded`, and `launchCheck` (model-installs.js:104-110). So making sidecars a launch-check requirement is right but already done, and it would not have caught R1.
- **What would have caught R1:**
  - (a) Spawn with `cwd` = the model's folder.
  - (b) A load proof before commit: run the loader once on a short clip.
  - (c) A registry lint: a `sidecarOf` file sits in its parent's folder, under the exact name the graph's `location` field records. The lint reads the small graph file at mirror time.

## 2. Architecture

**Verdict.** The pieces are right; who owns the flow is wrong.
- **Keep:** the registry, installer (queue, preflight, sha, parts, redownload-by-rename), store, loopback server, adapters and loaders, the engine record, `planCapture`, the capture-window worker and its gate, ModelRow.
- **What is wrong:**
  - (a) Commit before proof.
  - (b) The renderer orchestrates install → switch.
  - (c) CPU has no "loaded" concept.
  - (d) `warning` swallows failures.
  - (e) GPU disposes the old model before loading the new one, with no restore.

**Design: `app/main/model-selection.js` (new, about 250 lines), the only writer of "active".**

```
click → model:select(id) ──► job[id]: idle → downloading(pct) → verifying → loading → ready | failed{phase,code,reason}
                                         (skipped if installed)   (sha/size)  (load proof)
active changes ONLY on ready; failed ⇒ active unchanged (restored if it was unloaded for the attempt)
```

| Rule | How |
|---|---|
| One operation, in main | `model:select` returns right away (`{accepted, jobId}` or `{accepted:false, code, reason}` for unavailable rows). The controller runs install (the existing installer), then the proof, then the commit. It survives the popup closing (fixes R6). |
| One observable state | Broadcast `model:selection` `{rev, active:{engine,modelId}, pending, jobs:{[id]:{phase,pct?,code?,reason?,at}}}`. The picker is a pure view: radio = `active`, row status = `jobs[id]`. |
| "Selected" = ready and in use | **CPU proof:** `localSidecarAdapter.probe(id)` runs the row's loader once on the bundled self-test clip (§3b), with `cwd` = the model folder and a 30 s cap. Ready = exit 0 and a parsable result. **GPU proof:** `webgpu:load {modelId, jobId}` goes to the capture window, which already reports `webgpu:model-ready {ready, modelId}` / `webgpu:model-failed {modelId,…}` keyed by model, and already warms up on 1 s of audio (parakeet-js.ts:164). The proof uses a deadline. **Server proof:** test-connection plus switch, where `unsupported` counts as OK. **After the proof:** `engine.commit(id)` (today's `switchModel` without the swallowing catch) persists and releases the previous runtime: dispose the GPU when leaving the GPU. |
| Previous keeps serving | CPU is spawn-per-dictation, so it has nothing resident to keep. GPU→CPU: the GPU stays loaded until the CPU proof passes. CPU/server→GPU: the old engine keeps serving while the GPU loads. GPU→GPU: dispose, load the new model, and on failure send `webgpu:load` for the previous model (restore). Capture shows "switching…" (wait) meanwhile; see Q3. |
| Warnings never swallow | Remove engine-manager.js:785-788. A failure is `failed{phase, code, reason}` on the row (short text, full text in the title and the log). Superseded jobs end `idle`, never `ready`. |
| Backstop after commit ("probation") | Until the first successful dictation on a newly committed model, a `run-failed` or crash code from processAudio/processPcm reverts to the previous model and marks the job `failed{phase:'first-use'}`. After one success, failures are reported but never switch models: the user's choice stands. |
| Retry goes somewhere that works | A kept recording retries on its frozen model if that model is still active and not failed. Otherwise it goes to the current active model, and the reroute is logged (fixes R4; see Q2). |
| Boot | Restore `active`. A GPU model loads as today. A CPU model is proven lazily in the background. If the proof fails at boot, the row shows `failed` and nothing is auto-switched. |

**Files (rough):**
- **New:** `app/main/model-selection.js`.
- **Main process:** engine-manager.js (commit, probation hook, drop the warning path); engine-state.js (CPU ready/failed via the same fields); model-ipc.js (`model:select`, catalog `selected` = active, `job`); main-simple.js and preload.js (wiring).
- **CPU runtime:** local-sidecar-adapter.js (probe, `cwd`, `spawnImpl` seam); sherpa-process.js and loaders (`cwd`).
- **Capture window:** CaptureApp.tsx and init-wiring.ts (`webgpu:load {modelId}`; `attemptInit(modelId)`); recording-job.ts (retry target).
- **Picker:** SettingsPanel.tsx, model-catalog-view.ts, model-api.ts. The install→switch chain, `useAfterInstallRef`, `ackedInstallsRef` and the `selectModel` follow-ups all go.

## 3. Validation

### 3a. Linux end-to-end harness (real modules, fakes only at the edges)

**Files:**
- `testkit/fake-model-host.js` (fetch).
- `testkit/fake-sherpa.js` (spawn).
- `testkit/fake-capture-window.js` (GPU).
- `test/e2e-switching.test.js`.
- Reuses `testkit/electron-stub.js` (temp userData).

**Real code under test:** model-registry, model-store, model-installer, model-installs, model-ipc, model-server (real loopback), engine-manager, all three adapters and their loaders, model-selection.

| Edge fake | Behaviour |
|---|---|
| Registry scaling | The real registry, with every file's `bytes` set to `min(bytes, 64 KiB) + i` and `sha256` recomputed from deterministic content. Names, keys, args, `sidecarOf`, parts, storeKey, variants and sources are untouched. A guard test asserts only bytes/sha differ. This avoids the multi-GB temp files behind 78016b4. |
| `fetchImpl` | Serves every URL the store can build (mirror, Hugging Face, `parts`, Range) at the scaled size. It records each request so tests can count downloads. Faults: transport drop at 50%, 404, sha mismatch. |
| `spawnImpl` (fake sherpa) | **Reproduces the ORT behaviour seen in the log.** It checks every `--encoder/--decoder/--joiner/--nemo-ctc-model/--tokens` path at its expected size. Each registry `sidecarOf` file must exist at `path.join(cwd, basename)`; otherwise it exits `0xC0000409` with stderr `file_size … "<name>"`. Transducer rows require `--model-type=nemo_transducer`. Success prints `{"text":"<sentinel> w2 … wN"}`. Faults: crash, timeout. |
| Fake capture window | On `webgpu:load` it calls the real `model:ensure` and checks the spec: `encoderUrl/decoderUrl/tokenizerUrl`, `encoderDataUrl` and `decoderDataUrl` exactly when the row has those keys, and `filenames` equal to the upstream names. It GETs every URL from the real loopback server and checks the byte counts, then answers `webgpu:model-ready {ready:true, modelId}`. Faults: `model-failed{kind:'capability'}`, never answers, device lost after ready. |
| Remote | A fake endpoint (`/health`, `/v1/models` = [`srv-a`], transcriptions). Faults: down, 404 on the switch route. |

**Matrix:**
- Starting selection S ∈ {local-fast, webgpu-parakeet-0.6b (loaded), remote `srv-a`}.
- Target T ∈ {12 registry rows, `srv-a`}.
- Plus fault variants for the 5 selectable rows.
- Each cell gets a fresh userData with S installed and active.

**Assertions:**
- **A1 Outcome.** It is exactly one of:
  - `ready` (active===T);
  - `failed` with a non-empty reason that names the phase;
  - `refused` with reason === row `shortReason`/`statusReason`.

  For the 7 unavailable rows: refused, zero fetch requests, and `active` and engine-state.json unchanged.
- **A2 No silent success.** If the reply or broadcast says active===T, then T's job phase is `ready`, and a fixture clip routed exactly like a dictation succeeds with words>0. The CPU route is `engine.processAudio({model:T})`; the GPU route is the fake window's transcribe. No reply anywhere carries `warning` with `success:true`.
- **A3 Failure keeps the previous model.** On `failed`: active===S in memory and on disk, and S still transcribes. After a GPU→GPU failure, the fake window received `webgpu:load` for S.
- **A4 Legal state path.** Broadcasts follow the regex `idle (downloading+ verifying)? loading (ready|failed)`. `pct` is monotonic 0..100. No `ready` arrives before the load acknowledgement.
- **A5 Restart.** Rebuild every module from the same userData:
  - active is T if it reached ready, else S;
  - `launchCheck` marks nothing;
  - re-selecting T makes zero fetch requests (reused, not re-downloaded).
- **A6 Supersede.** Select A, then B before A finishes: the final active is B, A ends `idle`, and no broadcast after B's ready names A as active. A's download may finish and is kept installed.
- **A7 Survives the panel.** Select with no renderer subscribed (popup closed): it still ends `ready` (R6).
- **A8 Probation.** A fake-sherpa crash on the first dictation after a commit: active reverts to S, T is `failed{phase:'first-use'}`. After one success, a crash does not revert.
- **A9 Privacy.** The sentinel word never appears in the log file or any broadcast.

**Today's code fails** A1/A2 for Fluid CPU (the fake sherpa reproduces R1), A2/A3 for every injected fault (R2, R3, R5), A6 (R11) and A7 (R6). That is the point: the harness goes red now and green after items 2-5. A small companion test drives the real SettingsPanel through `testkit/ui-harness.mjs` from recorded `model:selection` traces. It asserts the radio is on `active` only, and the row text is the phase, the pct, or the short reason.

### 3b. What only Windows can prove, and the in-app Self-test

**Windows only:**
- sherpa.exe on Windows (working-directory resolution, DLLs, Defender, the 0xc0000409 path).
- The WebGPU adapter and shader-f16.
- ORT-web's WebGPU EP running the Fluid fp32 encoder (2.6 GB of external data in a 4 GB wasm heap) and the Phonon fp16 graph under 1.24.1.
- VRAM fit.
- Real downloads on the user's network.
- The portable exe's `resourcesPath`, and the loopback server behind the firewall.

**Linux can turn three of the A's into V before any build** (work item 1):
- The real Linux sherpa-onnx **v1.12.23** binary (the same core) on Fluid CPU with `cwd` set to the bin folder (expect R1) and then to the model folder (expect success or R10).
- A dump of the Fluid encoder's metadata from its 0.95 MB graph file.
- parakeet.js 1.4.4 on the ORT-web **wasm** backend in Node for the Fluid and Phonon fp32 graphs (shape, nMels, vocab and decoder state; not WebGPU).

**Self-test: worth building (about 250 lines main, 30 renderer, one asset).** It reuses the controller and proofs, covers exactly the Windows-only facts, and gives the maintainer one paste-able result.

| Aspect | Spec |
|---|---|
| Trigger | A "Self-test" button next to Debug (PopupApp.tsx:279), and the `--selftest[=installed\|all]` CLI flag, which works on a second instance like `--replay` (main-simple.js:205-212). |
| Per row | Unavailable → `SKIP <id> <code> "<shortReason>"`. Not installed (default mode) → `SKIP <id> not-installed <size>`. Otherwise: `select` through the controller (the same path as a click), wait for the terminal phase, transcribe the clip by the dictation route, then compute word error rate against the reference. Finally, re-select the original model and report `restored=<id> ok\|FAIL`. |
| Line | `SELFTEST 3.2.x <id> PASS\|FAIL phase=<p> t_dl=… t_load=… t_first=… words=<hyp>/<ref> wer=0.00 rtf=… backend=… variant=… [code=… reason="…"]`. A header line carries GPU adapter name, f16, sherpa version, ORT version and app version. The summary line is `N pass · N fail · N skip`. |
| Output | The app log, plus `userData/selftest-<stamp>.txt`. The popup shows the summary with a "Copy result" button. |
| Pass | `ready`, transcription succeeded, `words>0`, and normalised WER ≤ 0.30. |
| Clip | The repo has none (V: no .wav outside node_modules). Bundle one LibriSpeech test-clean utterance (CC BY 4.0), 3-5 s, 16 kHz mono s16 WAV (about 100-160 KB), in `assets/selftest/` with `reference.txt`. Add the attribution through gen-notice and an `extraResources` entry. The CPU proof in §2 uses the same clip. |
| Privacy | Logs only word counts and WER; never the hypothesis or the reference text. Reuse `wer`/normalise from scripts/eval-models.mjs, moved into a shared CommonJS module. |

## 4. Ordered work list (Sonnet workers, disjoint file ownership)

**Contract, fixed before items 3-6 start:**
- `model:select(id)` → `{accepted, jobId} | {accepted:false, code, reason}`.
- Push `model:selection` `{rev, active, pending, jobs}`.
- Main→capture `webgpu:load {modelId, jobId}`.
- Capture→main replies unchanged (`webgpu:model-ready` / `webgpu:model-failed`, keyed by modelId).

| # | What | Files (sole owner) | Test |
|---|---|---|---|
| 1 | **Probe first.** Linux sherpa v1.12.23 on Fluid CPU with the bin folder vs the model folder as `cwd`; dump the Fluid encoder metadata; parakeet.js on ORT-web wasm for the Fluid and Phonon fp32 graphs. Output: a V/A table appended to this doc. | `scripts/probe-models.mjs` (new) | The script exits non-zero on any mismatch |
| 2 | **CPU fix.** Spawn with `cwd` = the model folder; keep `binDir` on PATH. Add `probe(id)`. Thread a `spawnImpl` seam through to the loaders. Registry lint: each `sidecarOf` file sits in its parent's folder. | sherpa-process.js, loaders/sherpa-*.js, local-sidecar-adapter.js, local-model-manager.js, model-registry.js (lint) | cpu-loaders, local-sidecar-bootstrap, model-registry; plus a fake-sherpa case for the cwd rule |
| 3 | **E2E harness, red first.** §3a fakes and matrix, against today's code: record the failing assertions, then leave them as the acceptance gate. | testkit/fake-*.js, test/e2e-switching.test.js | Itself |
| 4 | **Selection controller.** The state machine, proofs, commit, restore, probation. Remove the warning swallowing. CPU ready/failed in the record. `model:select` and the catalog `job`. | model-selection.js (new), engine-manager.js, engine-state.js, model-ipc.js, main-simple.js, preload.js | model-selection.test.js (new), c-engine-manager, engine-state, model-ipc; item 3's A1-A8 |
| 5 | **Capture window.** The `webgpu:load {modelId}` handler; `attemptInit(modelId)`; restore-previous on request; retry target (Q2). | CaptureApp.tsx, init-wiring.ts, init-gate.ts, recording-job.ts | j-capture-app, init-wiring, e-recording-job, j-kept-and-retry |
| 6 | **Picker as a view.** One `model:select` call. Radio = `active`; row = job phase, pct or short reason. Delete the renderer orchestration. | SettingsPanel.tsx, model-catalog-view.ts, model-api.ts, ModelRow.tsx | model-picker, l3-popup-settings, plus the trace-driven ui-harness test |
| 7 | **Self-test** (§3b) and the bundled clip. `wer` moves to a shared module. | app/main/self-test.js (new), assets/selftest/*, PopupApp.tsx, package.json (extraResources). Two lines in main-simple.js go in after item 4 lands. | self-test.test.js, run with fake engines |
| 8 | **Phonon fp32 path** (R9). `ensure` falls back to the installed variant, or the controller installs the variant the probe needs, and the reason says which. | model-ipc.js (after 4) | model-ensure-spec |

**Order and parallelism:**
- Items 1-3 run in parallel. Items 4-6 run in parallel once the contract is fixed. Item 7 follows 4. Item 8 follows 4.
- Gate: `npm run gate` plus item 3 green. Then the maintainer runs Self-test on Windows and pastes the result.

### Questions only the maintainer can answer
1. **Should Self-test download models that are not installed** (about 4.7 GB: Fluid CPU 0.8 GB, Fluid GPU 2.67 GB, Phonon 1.26 GB)? *Recommend:* test installed models by default, and add a separate "Self-test incl. downloads" button for the one-time full run.
2. **Should Retry of a kept recording go to the model now in use** when its original model failed or was switched away from? *Recommend:* yes, and log the reroute. Today the frozen plan keeps Retry on the broken model (R4).
3. **What should happen during a GPU→GPU switch?**
   - Option A: keep the old model loaded while the new one loads. Switching stays instant, but both models must fit in GPU memory: about 4 GB for v2 + Fluid.
   - Option B: unload the old model, load the new one, and reload the old one if the load fails. This takes about 5-10 s with "switching…" shown, and is safe on small GPUs.

   *Recommend:* B now; A later only if measured VRAM allows.

## Probe results

2026-12-15 · work item 1 · reproduce with `node scripts/probe-models.mjs` (exits 1 on a mismatch, 2 when an input is missing). Linux sherpa-onnx **v1.12.23** (release asset `linux-x64-shared-no-tts`; the bundled Windows `sherpa-onnx-c-api.dll` carries the same version string `1.12.23`). Fluid CPU int8 files from Hugging Face commit `fa588e9`, all 7 at the registry byte sizes. Command line built by the real `sherpa-transducer.js` from the real registry row. Speech: LibriSpeech clip `test_wavs/0.wav` of the sherpa `nemo-ctc-en-conformer-small` release (6.6 s, 18 words).

| # | Fact | Result | V/A |
|---|---|---|---|
| a1 | `cwd` = the model folder: ORT finds `encoder-model.int8.onnx.data` | Loads, exit 0 | V (was A) |
| a2 | `cwd` = an unrelated folder (as with `cwd: binDir`): lookup fails | `cannot get file size: No such file or directory [encoder-model.int8.onnx.data]`, then SIGABRT (Windows: 0xc0000409). R1 reproduced exactly | V (was A) |
| b | Loads as a NeMo transducer and transcribes real speech | 18/18 words, WER 0.00, RTF 0.24 on 4 threads; output carries `durations` (TDT decode). **R10 refuted for CPU on 1.12.23** | V (was A) |
| c | Encoder metadata `url` contains `tdt` | `url=https://huggingface.co/FluidVoice-Labs/fluid-speech-pro#parakeet-tdt`; keys `vocab_size=8192`, `normalize_type`, `pred_rnn_layers`, `pred_hidden`, `subsampling_factor`, `feat_dim=128`, `model_type=EncDecRNNTBPEModel` all present | V (was A) |
| d | Registry: all `sidecarOf` files are in the same folder as their parent | True for the shipped row (enforced by a lint, item 2) | V |

**Not proven on Linux:** that the Windows exe (same sherpa core, ORT 1.23.2) resolves the relative `location` the same way. The logged `file_size ... "encoder-model.int8.onnx.data"` error matches, so it is expected; the Windows Self-test is the final proof.
