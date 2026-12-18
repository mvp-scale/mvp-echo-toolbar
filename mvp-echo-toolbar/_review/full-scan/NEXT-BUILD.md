# NEXT-BUILD: the next round of the toolbar (3.2.3 onward)

_2026-12-17 · consolidation only, no code changed · source of truth for decisions and rules: `session-handoff-facts.md`._
Tags: **V** checked today (`ls`, registry read, git) · **R** read in the cited doc · **A** assumption, with how to settle it.
Paths: code relative to `mvp-echo-toolbar/`; docs relative to `mvp-echo-toolbar/_review/full-scan/`. P1-P19 = probes in `all-models-plan.md` § 1; W1-W11 = its § 7.

## 0. Mission and the two modes
- Local, private Windows dictation toolbar; best in class for speed, reliability and ease on CPU and GPU. One user, utterances of 1-3 min; batch-1 latency matters, throughput does not.
- **Live (default mode):** click any field; clean natural utterances (punctuated, capitalised, a small buffer) are typed into the focused field as he speaks; he stops the mode when done. Offered only to models that measure about <= 0.5 s to first text and <= ~1 s per utterance after a pause; others are Recorded-only, never forced.
- **Recorded:** record everything, transcribe, whole text to the clipboard. One pass up to ~60 s; beyond that, blocks of <= 20 s cut at the quietest 200 ms inside the last 3 s (snap-20).
- One resident model kept warm; no large model bundled; a row the user sees is a row that runs on this PC.
- Hotkeys today: Ctrl+Alt+Z Recorded, Ctrl+Alt+Shift+Z Live (`app/main/main-simple.js:116-118`, V). Swapping them is open (§ 5).

## 1. Initiatives, in dependency order

**"Done" for anything model-facing:** the lab's 10-check acceptance table (`research/asr_results/a3.md` § A, question 4: files, load, silence proof, short WER, determinism, 3-min clip, offline restart, switch away/back, failure reason, live gate) passes on the layers named, **plus** one real run on the machine that ships it, written as an `evidence` record in the registry (`all-models-plan.md` § 6). A unit test alone never makes a row "ready".

| # | Initiative | Done = | Files / seams | Proven on | Size |
|---|---|---|---|---|---|
| 1a | **Build stamp** | footer, log header and every test/lab/self-test result line carry `version · commit · build time · Electron · sherpa/Cactus/ORT-web versions · OS build` (a3 § A q2); app-check asserts the stamp's commit = `git rev-parse --short HEAD`; his CI exe shows the CI sha | `vite.config.ts` (define), `app/main/logger.js` (header), `engines.lock.json` (versions), `app/renderer/app/PopupApp.tsx` (footer). No stamp exists today (V, grep) | gate, app-check, his PC | S |
| 1b | **Self-describing row states** | each row shows one state + the failing step + a short reason + the build id: `absent → downloading → verifying → unpacking → spawn check → loading → warm decode → silence proof → ready`; "ready" needs a warm decode **and** 0 words on 5 s of silence | `app/main/model-selection.js` (already: download → verify → load proof → commit, restore on failure), `model-installer.js`, `model-archive.js`, `app/renderer/app/model-catalog-view.ts`, `components/ModelRow.tsx` | gate, e2e switching harness, app-check | M |
| 1c | **Copy diagnostics** | one button copies one JSON: stamp, every row's state, GPU verdict, log tail; a leak test proves no dictated text | `app/main/logger.js`, IPC + preload allowlist, `components/SettingsPanel.tsx` | gate, app-check, his PC | S |
| 2a | **Decode-only CPU speed probe** (no app code) | a table per CPU row of load vs warm decode: 2+ files in ONE sherpa process, 8 threads, clips 6.6 s and 60/120/180 s, under Wine (the shipped Windows exe) and Linux native. Compare with the lab's 37-44x (a different model: Parakeet v2 0.6B on Python ORT). Multi-file arguments of `sherpa-onnx-offline`: A, confirm with Context7 `/k2-fsa/sherpa-onnx` first | probe dir outside the repo; result appended to `all-models-plan.md` § 1 as P20 | Wine, Linux | S |
| 2b | **Persistent CPU engine host** | one resident model, prewarmed at selection; fed 16 kHz float PCM (the CPU path's WebM → ffmpeg goes); per-call exe kept as fallback until Windows CI loads the host; acceptance checks 2, 5, 6, 7, 8 on every CPU row; idle CPU ~0 (no spinning) | new `app/main/cpu-engine-host.js` (Electron `utilityProcess`; sherpa-onnx-node, or a stdin protocol if the addon fails: choose on 2a numbers + a Windows CI load test), `app/stt/adapters/local-sidecar-adapter.js`, `loaders/sherpa-process.js`, `loaders/cactus.js` (Cactus WASM warm path, P15), `model-selection.js` load proof. No `utilityProcess` in the app today (V) | Linux, Windows CI (addon under Electron 43 on Windows: A), his PC (speed) | L |
| 3 | **Capability-filtered picker** | rows that cannot run on THIS PC are hidden or sit in a collapsed "Not supported on this PC" group with a neutral reason; rows blocked by our own unfinished work are not shown; no "experimental", no red "needs an engine / no CPU build / needs a WebGPU runtime" text (a registry test enforces both); per-machine GPU verdict persisted: adapter, fallback flag, shader-f16, limits, a timed load test (ok/slow/failed/crashed), a crash sentinel; re-probe on adapter/driver/app/ORT change or `device.lost` (answers1 § A row 9) | `app/stt/model-registry.{json,js}`, `test/model-registry.test.js`, `model-catalog-view.ts` (the `experimental` status type still exists, V), `SettingsPanel.tsx`, `app/renderer/app/webgpu/{backend-probe,fp16-verdict,session-proof}.ts`, `init-wiring.ts`; mock-ups `mockups/app-no-gpu.png`, `picker-v2-top.png` | gate, app-check (no GPU here: GPU rows must land in "not supported"), his XPS (Intel adapter case) and desktop | M |
| 4 | **Remaining models** | one row at a time, each with the acceptance table + a real run (§ 2) | per row, § 2 | per row | M each |
| 5 | **Live mode v1** | utterances typed into the focused field; per-model qualification; A/B against Recorded on 1-3 min clips, reported in the lab's format (a3 § B q8: WER, words changed, sentence-end agreement, first text, utterance text after a pause, wait after stop) | replaces the fixed windows in `app/renderer/app/live/{rolling-chunker,stitch,live-config}.ts`; plug-in point `app/main/live-ipc.js` (`live:update`); new main-process typing module (koffi); needs 2b | Linux (WAV replay through the pipeline: timings, WER), app-check (no typing), his PC (typing matrix) | L |
| 6 | **Recorded snap-20 splitting** | pure splitter per answers2 § 4 q8; unit tests; deletion audit on long clips: 0 runs of >= 5 deleted words | `app/renderer/app/webgpu/chunk-plan.ts` (today 30 s windows; the lab's 30 s strategy lost text on 4/45 clips, R); the CPU path (A: whether it splits at all, read `local-sidecar-adapter.js`) | gate, Linux replay | S |
| 7 | **Self-test + GPU lab + clean machine** | packaged `--selftest` runs checks 1-9 per installed row, stamped; `--gpu-lab` as in `all-models-plan.md` § 5 (L4) incl. the ORT JSEP vs WebGPU-EP A/B; the CI exe run in Windows Sandbox | new `app/main/lab/*`, `app/renderer/lab*`, seams 1-5 of `all-models-plan.md` § 5; the lab's `.wsb` + `selftest.ps1` are NOT in this repo and were never run (a3 § A q3) | Linux (lab on SwiftShader), his PCs, Sandbox on his PC | L |
| 8 | Later | Archive / Remove (`mockups/archive-a.png`, `archive-b.png`); log levels (`logging-plan.md`); music robustness (Whistle; needs WER evidence) | — | — | — |

**Order notes.** 1a first: every later Windows report must name its build. 2a before 2b: measure the gain before building. 3 can start after 1b. 6 is small and independent. 5 waits for 2b. GPU rows in 4 can be proven through the picker's load proof + copy diagnostics on his PC; the ORT A/B needs the GPU lab (7), so pull that slice forward only if he wants Redux GPU early.
**W-list status (V: commits + files):** W1 sherpa 2.0.4 and W3 Whistle CPU done (`690fba4`); W5 partly (evidence on 4 CPU rows; 2 GPU rows still `experimental`); W2 eval-v1, W4 conversions, W6 bench, W7-W11 not started (`test/fixtures/eval-v1`, `app/shared/eval.js`, `scripts/convert/`, `scripts/bench-cpu.mjs` absent).

**Live v1 detail** (lab numbers are Parakeet v2 0.6B CPU INT8 on Linux, not our models):
- Endpointing: energy gate RMS 0.012 on 100 ms frames, `silence_ms` 600, soft cap 12 s (cut at the latest quiet run >= 250 ms), hard cap 28 s, min decode 400 ms (answers2 § 2 q3-q4). 33 % of commits were caps, not pauses (a3 § B q5). Silero VAD is the measured alternative (P17).
- Re-decode the open utterance every 300 ms on the warm engine; release words with LocalAgreement (`Emitter`, `lcpWords`, `policyWords`, presets; answers2 § 2 q2). Start with `sentence` (whole utterance at the pause: 0 contradicted words), tune later.
- Punctuation and case come from the model (v2/v3/Fluid Pro emit them, a3 § B q6). 110M CTC and Whistle: A, check on the first replay.
- Typing (`research/typing-injection.md`): koffi → `user32!SendInput` with `KEYEVENTF_UNICODE` from main. Committed text only, append-only, no backspace; wait until the hotkey modifiers are released; stop on a foreground-window change; elevated target (UIPI, SendInput returns 0) → clipboard + a visible notice; one space between utterances; never log text. koffi under Electron 43: A (Context7 + a probe); pin its exact version (CI has no lockfile).
- Qualify: first text <= 0.5 s and utterance text <= ~1 s after a pause (lab v2 CPU: 233 ms / 755 ms median).

## 2. Per-model matrix (status read from `app/stt/model-registry.json` today, V)

| Row id | Side | Registry | Evidence | Blocker | Next action |
|---|---|---|---|---|---|
| local-fast (Parakeet 110M CTC, bundled) | CPU | ready | Wine WER 0 (registry evidence) | none | 2a; Windows CI CPU check |
| local-fluid-speech-pro | CPU | ready | Wine WER 0 + his Windows logs | slow per call (Wine load 10.7-13.7 s, P1/P2) | 2a → 2b |
| local-parakeet-redux | CPU | ready | Wine WER 0; official k2-fsa int8 archive, installer unpacks it with tar | none (the 4-bit split is faster and more accurate, P18, but needs self-hosting: not approved) | real run on his PC; 2b |
| local-whistle | CPU | ready | Wine WER 0 (Cactus 4.0.0 exe); he confirmed it works | weak with background music (his report; never measured) | 2b (Cactus WASM warm); music in 8 |
| local-cohere-nano | CPU | unavailable; its text "needs sherpa > 2.0.4" is wrong for the ORT route | ORT-CPU decode WER 0 in a Linux probe from pinned HF files (P12) | a loader (Earshot port on ORT CPU, W9); no self-hosting | loader in the 2b host (runtime A: onnxruntime-node or ORT wasm); Linux + Windows CI + his PC |
| local-phonon-2.5-en | CPU | unavailable | split method proven on same-structure graphs (P6); full run never done | only routes: our converted files (hosting not approved) or parakeet.cpp GGUF 675 MB (a new runtime) | per § 5: remove the row unless hosting is approved |
| Fluid Mini (candidate, not in registry) | CPU | — | none; HF lists ~298 MB ONNX (frontend/encoder/decoder/joint) + `transcribe.py`, CC-BY-4.0 (a3 § C, R) | runner unknown | wait for the lab recipe; then an ORT-CPU loader trial |
| webgpu-parakeet-0.6b | GPU | ready | real dictations in his logs; no registry evidence record | none | evidence record from a stamped run (1a, 1c) |
| webgpu-fluid-speech-pro | GPU | experimental (wording must go) | never run on a GPU | 2.59 GB fp32 buffer in the renderer (A) | run on his Ampere desktop |
| webgpu-phonon-2.5-en | GPU | experimental (wording must go) | worked on 3.2.1 on his PC; decoder row changed to fp32 since, unverified | re-verify | run on his desktop |
| webgpu-parakeet-redux | GPU | unavailable | WER 0 on ORT-web 1.31.1 native WebGPU EP over SwiftShader (P10); the shipped JSEP bundle fails a Conv kernel | ORT-web >= 1.30 (§ 5) | A/B v2/Fluid/Phonon on both bundles on his GPU |
| webgpu-cohere-nano | GPU | unavailable | graphs load in ORT-web 1.24.1 wasm (P12) | `app/renderer/app/webgpu/loaders/earshot.ts` is a 7-line stub (V) | Earshot port (W9) after the CPU loader |
| webgpu-whistle | GPU | retired | no WebGPU build exists (P14, P15) | true blocker | hide it (3) |
| Nemotron streaming 0.6B (candidate) | CPU | — | none (`research/streaming-asr.md`) | not approved | parked |

GPU hybrid runs its WASM part single-threaded (`file://`, no cross-origin isolation; R, facts). His PCs: RTX Ampere desktop; Dell XPS 15 7590 (UHD 630 + GTX 1650; Chromium picks the Intel adapter unless the per-app Windows graphics setting is changed: lab-measured in Chrome, A in Electron).
**Lab inputs still pending** (a3 TODO): live timings at 60-180 s, silence 300/400 ms, restart probe, recipes for 110M/Redux/Fluid Mini/Silero, cold disk cache, anything on Windows.

## 3. Test chain (run from `mvp-echo-toolbar/`)

| Layer | Command | Proves | Cannot prove | Needs |
|---|---|---|---|---|
| Engines | `node scripts/fetch-engines.mjs --check` (disk only); `npm run fetch-engines` (download) | sherpa 2.0.4 + Cactus 4.0.0 match `engines.lock.json` size and sha256 | runtime behaviour | network for the fetch |
| L1 gate | `npm run gate` (typecheck + `node --test` + vite build) | logic, IPC, registry lint, the e2e switching harness (`test/e2e-switching*.test.js`; known reds in `test/fixtures/e2e-known-red.json`) | Windows, real models, Electron | 2415 tests at `ed3701c` (facts; not re-run today) |
| L2 Wine | `npm run wine-check` [`-- --row <id>` · `--seed-dir <dir>` · `--max-wer 0.3` · `--no-control`] | the shipped Windows exes take the loader's flags and files; WER on `test/fixtures/wine-ref/ref.wav` | Electron, UI, installer, Windows paths, real speed (one cold process per call, Wine start included) | `/usr/bin/wine`; prefix `$HOME/.cache/mvp-echo-wine`; model cache `$HOME/.cache/mvp-echo-test-models` (all present, V); downloads missing files. Internals: `local-test-chain.md` |
| L3 app-check | `npm run app-check` [`-- --no-build` · `--no-shots`] | the real Electron 43 app, headless, driving the real popup (`test/app-e2e/app-e2e.test.mjs`): UI, IPC, switching; writes `mockups/app-*.png` | GPU rows, Windows | Linux sherpa at `MVP_SHERPA_LINUX_DIR` (default `/tmp/probe-sherpa`, present today, V; `/tmp` can be wiped: re-fetch the linux-x64 release), `/usr/bin/ffmpeg`. Not in the gate |
| Probes | `node scripts/probe-models.mjs --sherpa-dir … --model-dir … --wav … --ref "…"` (exit 0/1/2); `npm run mirror-model` | one row through the real loader on Linux sherpa | Windows | probe dirs under `/tmp` (may be gone) |
| L2w Windows CI | `gh workflow run test.yml --ref dev` (windows-latest, `npm run gate`); only on his word | Windows paths, temp dirs, path separators in tests | GPU, real speed | `gh auth switch -u mvp-scale` |
| Build | `gh workflow run build-electron-app.yml --ref dev` (runs the gate first), then `gh run download <id> -n "MVP-Echo-Toolbar-Windows-Portable-<sha>" --dir dist`; only on his word | the exe he tests | — | replace the previous exe in `dist/`; no per-build folders, no duplicates |
| L4 his PCs | the CI exe + copy diagnostics (1c) / logs | GPU rows, real Windows speed, typing, hybrid GPU | — | his time |
| Not built yet | L1.5 Node ORT-wasm conformance, L3s SwiftShader nightly, L5 Self-test, GPU lab, `model-conformance.yml` | — | — | design: `all-models-plan.md` § 5 |

**Windows CI gate lessons** (commits `1649d4a`, `290d21e`, `78016b4`, `1551504`, `ed3701c`): commit test fixtures (wav) instead of generating them; path-neutral expectations (`path.join`, no `/` literals, normalised archive listings); an isolated temp dir per test with `TEMP`/`TMP` set for `os.tmpdir`; delete planted multi-GB temp files after each test (ENOSPC on the runner); the runner may lack `unzip` (bsdtar); the hoisted `onnxruntime-web` path differs; `npm install` is unpinned (no lockfile), so pin every new dependency exactly.

## 4. Process rules
1. **Listen first.** On feedback or a complaint: restate it, wait for "go". No agents, probes, builds or fixes before that. Ask before launching any agent (default 1-3, Sonnet; Opus only for the hardest gates).
2. **No guessing.** Library/runtime facts from Context7, official guides, Hugging Face model cards. Tag every claim V/R/A. "Ready" or "tested" only with a real run and a report line.
3. **Probe before building on an unknown** (with his go); write the failing check first.
4. **Commit, push, dispatch only on his word** ("commit and build"); stage your own files only; `gh auth switch -u mvp-scale` first. Test builds: bump the patch 3.2.x in BOTH `package.json` (inner canonical, root synced); CI exe straight into `mvp-echo-toolbar/dist/`. Release only after his sign-off, by the CLAUDE.md pipeline; never touch `main`.
5. **Wording.** Never "experimental"; no red engine/runtime text on a row; a failure names the step and the build.
6. **Privacy.** No dictated text in logs or test output (word counts and WER only). Raw PCM only for models.
7. **Replies.** Bottom line in 2-4 lines; one traffic-light ask at the top; detail goes in repo docs. Voice typos: "Babel" = Fable, "phone on" = Phonon, "web GPU" = WebGPU.
8. **Search.** `grep` is an indexed override here; use `/usr/bin/grep -rn` for literal text.
9. **Before any commit:** `ELECTRON.md` (lab doc, untracked) is not covered by `.dev-only`; move it under `_review/` or list it there.

## 5. Open decisions (his call)

| Decision | Blocks | Recommendation |
|---|---|---|
| Phonon CPU: host our converted files on our GitHub Release, or drop the row | 4 (Phonon CPU) | Drop the CPU row now; keep Phonon GPU |
| ORT-Web >= 1.30 native WebGPU EP | Redux GPU | Switch only if the A/B on his GPU shows v2/Fluid/Phonon no worse |
| Hotkey swap (main hotkey = Live, Recorded = Shift variant) | 5 rollout | Decide after the Live A/B; keep as is until a model qualifies |
| First-run default GPU when WebGPU works | 3 | Yes, once the persisted verdict + load proof pass on a discrete adapter; CPU otherwise |
| Licence for the lab's code (emit policy, snap-20, protocol, `.wsb`) | ports in 5, 6, 7 | He declares Apache-2.0 (the app's licence) before anything is ported |
| Windows Sandbox on his PC | 7 | Yes, once Self-test exists (A: needs Windows Pro or Enterprise) |
| CPU path records WebM then ffmpeg (may break "raw PCM only") | 2b | Feed raw 16 kHz PCM to the warm host; ffmpeg leaves the CPU path |
| Raw PCM vs filtering for music robustness | 8 | Keep raw PCM; revisit only with WER evidence on a music set |

## 6. First 30 minutes
1. `/go`: read `GO.md`, compare with `git status --short` and `git log --oneline -3`. A mismatch → stop and ask.
2. Read this file § 0, § 1 (rows 1a-2b), § 4; read `session-handoff-facts.md` once.
3. Confirm the environment (local only, nothing committed):
   ```
   cd /home/corey/projects/mvp-echo-toolbar/mvp-echo-toolbar
   node scripts/fetch-engines.mjs --check
   npm run gate
   npm run wine-check            # CPU rows PASS; downloads into ~/.cache only if a file is missing
   npm run app-check -- --no-shots
   ```
   Note each layer's pass count; report any failure before anything else.
4. Ask him ONE yellow question: "Start 1a, the build stamp (then 2a, the CPU speed probe)?" Wait for "go".
5. On go: write the app-check assertion first (stamp commit = HEAD), then the stamp; run `npm run gate` and `npm run app-check`; show the diff; commit only on his word.

## 7. Resources (pointers, no copies)

| Need | Where |
|---|---|
| Decisions, rules, model status (authoritative) | `session-handoff-facts.md` |
| Probes P1-P19, row matrix, CPU strategy, optimisation, test layers, evidence rule, W1-W11 | `all-models-plan.md` §§ 1-7 |
| Selection controller (done in 3.2.1) | `switching-plan.md` |
| Wine check internals | `local-test-chain.md` |
| Log levels (later) | `logging-plan.md` |
| Lab: acceptance table, row states, Sandbox, live A/B, endpointing | `research/asr_results/a3.md` |
| Lab: recipes, emit-policy code, energy gate, streaming protocol, snap-20 code, Windows failure causes | `research/asr_results/answers2.md` |
| Lab: GPU states, probe/verdict design, restart, typing practice | `research/asr_results/answers1.md` |
| What we asked the lab | `research/asr_results/questions2.md`, `questions3.md`, `questions-for-electron-lab.md` |
| Lab's runtime guide for Electron (untracked; code-relative path) | `ELECTRON.md` |
| Streaming, typing, WebGPU, model files, sherpa releases | `research/{streaming-asr,typing-injection,webgpu-runtimes,model-files,sherpa-support}.md` |
| Model candidates and landscape | `2026-model-candidates.md`, `model-landscape-2026-12.md` |
| Mock-ups | `mockups/` (picker-v2, app-*, archive-a/b, debug-log-view, settings-logging) |
| Off switches | `switches.md` |
| History, do not plan from (pre-3.2.1) | `TODO.md`, `status-3.2.0.md`, `GOALS.md`, `goal-plan.md`, `model-integration-plan.md` |
| Code seams | registry `app/stt/model-registry.json`; CPU loaders `app/stt/adapters/loaders/`; GPU loaders `app/renderer/app/webgpu/loaders/`; controller `app/main/model-selection.js`; installer `app/main/model-installer.js`, `model-archive.js`; live `app/renderer/app/live/`, `app/main/live-ipc.js`; engines `engines.lock.json`, `scripts/fetch-engines.mjs`; mirror `scripts/mirror-model.mjs`; hotkeys `app/main/main-simple.js:116-118` |
