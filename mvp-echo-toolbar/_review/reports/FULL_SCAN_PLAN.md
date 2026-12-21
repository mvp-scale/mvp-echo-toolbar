# FULL_SCAN_PLAN — the engineering plan behind the scan

_2026-11-27 · companion to `FULL_SCAN.md` (the findings) · this file is the method: which patterns to install, in what order, how each is measured, and whether the speech model is still the right one._

## Bottom line

- **Fix patterns, not findings.** The 65 findings in `FULL_SCAN.md` are instances of nine missing patterns. Installing each pattern once, at the resource it protects, closes its findings together and stops the next one appearing.
- **Measure first.** Phase 0 adds timing marks and records a baseline on both Windows machines. No target in this plan is a number yet; each is set from that baseline.
- **Model verdict: stay on `parakeet-tdt-0.6b-v2` for the GPU engine.** It is still the best English model the app's GPU runtime can load. One newer family member is 0.13 WER points better on paper and is worth a measured trial on the CPU engine only. Detail in "Model refresh" below.

## Rules of evidence

1. Every claim carries a mark: **Verified** (Windows build, seen in a log), **Probed** (ran headlessly against real Electron/ORT), **Tested** (unit tests), **Assumed** (read from code). Same scale as `PLAN.md`.
2. Nothing ships on by default until it is Verified.
3. A change that claims a speed or reliability win states the metric, the before number and the after number, from the same machine and the same input.
4. Two measurements that disagree mean the binary is checked first (`BRIDGE.md`: artifacts carry the commit sha).
5. One pattern per release where practical, so a regression has one suspect.

---

## Phase 0 — instrument and baseline (before any fix)

Today there is no per-stage timing anywhere, so "slow start" and "hang" cannot be told apart from a log. This phase changes no behaviour.

| Metric | Mark to add | Where | How it is read |
|---|---|---|---|
| Launch → tray icon visible | `t_tray` | `app/main/main-simple.js` (`whenReady`, tray create) | log line with ms since process start |
| Launch → hotkey registered | `t_hotkey` | same | same |
| Launch → engine ready | `t_ready` | `app/stt/engine-manager.js` (state becomes `ready`) | same |
| Exe start → process start (self-extract) | wall clock outside the app | PowerShell `Measure-Command` around launch-until-log-exists | script in `_review/` |
| Hotkey down → first audio frame | `t_first_frame` | `app/renderer/app/audio/AudioCapture.ts` | per recording |
| Hotkey up → text on clipboard | `t_text` | `CaptureApp.tsx` stop path → main clipboard write | per recording |
| Model load (disk → session ready) | `t_load` | `webgpu/inference-orchestrator.ts` | per load |
| Engine switch → ready | `t_switch` | `engine-manager.js` | per switch |
| Init attempts per session | counter | `CaptureApp.tsx` init | must be small and finite |
| Working set and VRAM, idle and after 50 dictations | sampled | `_review/vram-timeline.ps1` (exists) | CSV |

**Baseline protocol**

- Machines: the 3090 Ti box and the XPS 15 7590 / GTX 1650 (both already used in `BRIDGE.md`).
- Each launch metric: 5 cold launches (after reboot) and 5 warm, report median and worst.
- Each dictation metric: a fixed set of WAV files pushed through `--replay`, 10 runs each, report median and p95.
- Output: one table committed as `_review/full-scan/baseline.md`, with the exe's commit sha in the header.

**Exit:** the table exists for both machines. Targets for every later phase are written into it then, by the maintainer, from real numbers.

---

## The nine patterns

Each pattern lists what a senior reviewer checks, where the scan found it missing (IDs resolve in `FULL_SCAN.md`), the standard fix, and the number that proves it.

### P1 — Every wait has a deadline

- **Check:** no `await` on the network, IPC, a worker, a child process or the GPU can pend forever. The deadline lives in one helper, and a timeout yields "unknown, retry later", never a capability verdict.
- **Missing at:** MP-02, EN-02, MP-03, CW-08, EN-04, MP-13, EN-01. Full list: `raw/H1-resource-inventory.md` table 8.
- **Fix:** one `withDeadline(promise, ms, label)` in main and one in the renderer; `AbortController` threaded into every `fetch`; stall timers on streams (reset per chunk, not one total timeout, because a 1.2 GB download is legitimately long).
- **Deadline values come from the Phase 0 baseline** (for example a multiple of the worst observed `t_load` on the slower machine), not from intuition.
- **Proof:** a test per wait using a fake clock and a never-resolving stub; count of un-deadlined awaits in the inventory goes to zero.

### P2 — Retries are bounded where the resource lives

- **Check:** the limit and backoff sit inside the operation, so every caller inherits them. A failure cannot cause the event that triggers the next attempt.
- **Missing at:** CW-01 (unbounded load loop), CW-07 (no way back after three strikes), EN-01 (retry that cannot succeed), MP-04 (crash counter that resets itself).
- **Fix:** strike count plus exponential backoff inside the single-flighted init; main rebroadcasts state only when the visible record changed; strikes reset on a user action and after a cooldown; crash counting over a time window.
- **Proof:** the init-attempts counter from Phase 0. With the model server deliberately unreachable, attempts per minute are finite and logged.

### P3 — One state machine, with a way out of every state

- **Check:** every status has a defined exit on success, failure, timeout and cancel. There is a real `failed` state. Readiness can go down as well as up.
- **Missing at:** BRIDGE #12, EN-05, EN-06, CW-06, MP-05, MP-08.
- **Fix:** start from the classification design in `raw/S3-stt-engines.md` (failure kind tagged by pipeline phase in the worker: transport, capability, cancelled, unknown). `failed` is never persisted.
- **Proof:** a transition table test in `test/engine-state.test.js` that enumerates status × event and fails on any undefined cell.

### P4 — Decisions key on what the operation is about

- **Check:** nothing with duration reads "the currently active engine" after it started. This is the RC-1 shape named in `BRIDGE.md`.
- **Missing at:** EN-12 (seven remaining instances), CW-04 (stop routes on live readiness).
- **Fix:** the capture plan is already frozen at start; extend it to stop and to error labelling. Pass the model id through every async hop.
- **Proof:** a test that switches engine mid-recording for each engine pair and asserts where the audio went.

### P5 — Every resource has an owner that releases it

- **Check:** each acquire has a release on success, error and quit: child processes, sockets, the model server, workers, audio nodes, timers, listeners, temp files.
- **Missing at:** no `.kill()` anywhere in `app/`; MP-11 (quit unbounded, `.part` files left); CW-03 (capture teardown has no caller); inventory tables 3 and 5.
- **Fix:** a small disposer registry in main that `before-quit` drains with a deadline, then exits regardless; live children tracked in a set; capture engine rebuilt when frames stay at zero.
- **Proof:** after quit, no `sherpa-onnx` or app process remains (checked by script); working set and VRAM after 50 dictations within a stated margin of the idle baseline.

### P6 — The process is supervised

- **Check:** the app notices and recovers from the events that silently kill a tray utility.
- **Missing at:** MP-12 (no `child-process-gone`, `unresponsive`, popup/welcome crash, or `powerMonitor` handling), MP-09 (second launch damages the first), MP-07 (zombie holding the lock), UX-05 / MP-06 (dead hotkey unreported).
- **Fix:** single-instance lock before any side effect; handlers for GPU-process loss and resume that re-verify hotkey, capture window and model readiness; validate config before use.
- **Proof:** a Windows checklist run with `--diag`: sleep/resume, kill the GPU process, launch twice, unplug the headset. Each ends with a working hotkey and a log line saying what was recovered.

### P7 — User data is never destroyed by a failure

- **Check:** a failed step leaves the user's audio, model files and settings as they were.
- **Missing at:** CW-05 / EN-07 (failed transcription deletes the only copy), CW-09 (mic loss discards PCM), CW-02 and XB-1 (model files pruned or re-downloaded on a wrong verdict), EN-03 (torn config changes the engine and can lose the key).
- **Fix:** keep the last recording until a result is delivered, bounded to one; prune a model variant only after its replacement has loaded successfully in this session; atomic config writes with last-good fallback.
- **Proof:** fault-injection tests: fail transcription, truncate each config file, kill the model server mid-load. Assert bytes on disk and the selected engine are unchanged.

### P8 — Every state has a signal, and the table is tested

- **Check:** for each state the user can be in, there is something to see or hear, and it is true.
- **Missing at:** UX-01 to UX-06, UX-12. The matrix in `raw/S3-ux-polish.md` §1 is the specification.
- **Fix:** the tray, tooltip, sound and popup text are derived from the one state record through one mapping function.
- **Proof:** a test with one row per state in the matrix; an empty cell fails the build.

### P9 — The gate is real and reaches the seams

- **Check:** tests run on every build, and the wiring between modules is exercised, since that is where every Windows defect has been.
- **Missing at:** `npm test` runs 0 tests on Node 22; CI runs none; `main-simple.js` lifecycle, `remote-adapter.js` and `whisper-remote.js` have no tests.
- **Fix:** repair the script, add the step to CI, and add a small headless-Electron seam suite in the style of `_review/loopback-probe/` (launch, load a model from the loopback server, crash the renderer, quit).
- **Proof:** CI shows the test count; the seam suite runs in CI or, if headless Electron is not viable there, locally as part of the release checklist.

---

## Order and exit criteria

| Phase | Installs | FULL_SCAN areas | Exit criterion (measured) |
|---|---|---|---|
| 0 | Timing marks, baseline | — | Baseline table for both machines, targets written |
| 1 | P9 | A | Test count visible in CI; red tests block `dist` |
| 2 | P1, P2 | B | Zero un-deadlined awaits in the inventory; init attempts finite with the server down |
| 3 | P5, P6 | D, E (capture rebuild) | Windows checklist passes; no orphan processes after quit |
| 4 | P7 | E, I, C option 1 | Fault-injection tests green; no model bytes change on any failure path |
| 5 | P3, P4 | C option 2 | Transition table has no undefined cell; `failed` reachable and recoverable on Windows |
| 6 | P8 | F | State matrix test has no empty cell |
| 7 | Startup | G | `t_tray`, `t_hotkey`, `t_ready` medians against the Phase 0 targets |
| 8 | Engines, product gaps | H, J | Per feature |
| 9 | Native runtime probe (parked) | — | Native-against-Electron table; maintainer's go or no-go |

### Phase 9 — native runtime probe (parked until phases 0 to 8 are done)

Moving off Electron to a native app is deferred, by the maintainer's decision on 2026-11-27, until every phase above is complete.

- **Why it waits:** Electron hosts the GPU engine (WebGPU through parakeet.js and onnxruntime-web), so leaving it means rebuilding inference, capture and model loading. None of the scan's findings is caused by Electron, and the nine patterns carry over to any runtime.
- **What it would buy:** a small exe, near-instant start, lower idle memory, and the two features Electron blocks without native modules (push-to-talk on key release, auto-paste).
- **The gating question is inference, not the GUI toolkit.** Can Parakeet run natively on any vendor's GPU at the speeds recorded in the Phase 0 baseline?
- **Probe:** a small native test (ONNX Runtime or sherpa-onnx on the GPU) on both Windows machines, using the same recordings and decision rule as the model harness above.
- **Toolkit note:** GPUI (Zed's toolkit) was pre-1.0 with tray and global-hotkey support only from third-party add-ons when checked on 2026-11-27, from one web search. Re-check at the time; do not carry this forward as fact.
- **Exit:** a table of native against Electron for time to text, launch time and idle memory, and a go or no-go from the maintainer.

Phases 2 to 6 share `CaptureApp.tsx`, `main-simple.js` and `engine-manager.js`, so they run in sequence. Phase 7's packaging work touches none of them and can run alongside any phase once the installer decision in `FULL_SCAN.md` is made.

After each phase the Phase 0 measurements are re-run on the same machines and appended to `baseline.md`. A phase that moves a number the wrong way is not done.

---

## Model refresh — is the current model still the best?

Scope: the NVIDIA Parakeet family only, as asked. Figures are the publishers' own, fetched 2026-11-27. They were measured on NVIDIA GPUs in NeMo, not in this app; none is a measurement of this app.

### What the app runs today

| Engine | Model | Where set |
|---|---|---|
| GPU (WebGPU) | `parakeet-tdt-0.6b-v2`, fp16 or fp32 encoder | `app/renderer/app/webgpu/inference-worker.ts:96` |
| CPU (sherpa-onnx) | `parakeet-tdt_ctc-110m`, int8 | `app/stt/local-model-manager.js:14` |
| Remote | `parakeet-tdt-0.6b-v2-int8` (default), `-v3-int8` | `SettingsPanel.tsx:26-27` |

### The family, by published numbers

| Model | Released | Languages | Mean WER (Open ASR sets) | RTFx (publisher) | License | Runs on our GPU path | Runs on our CPU path |
|---|---|---|---|---|---|---|---|
| `parakeet-tdt-0.6b-v2` | 2025-05-01 | English | 6.05 | 3,386 | CC-BY-4.0 | **Yes (current)** | Yes, sherpa int8 archive exists |
| `parakeet-tdt-0.6b-v3` | 2025-08-14 | 25 European | 6.34 on the card, 6.32 in its metadata | 3,333 | CC-BY-4.0 | Yes (in parakeet.js) | Yes |
| `parakeet-unified-en-0.6b` | 2026-04-07 | English | 5.91 offline, against 6.04 for v2 in the same table | not stated | NVIDIA Open Model License | **Unknown** (RNN-T, not TDT; not in parakeet.js 1.4.4) | Yes, sherpa int8 non-streaming archive exists |
| `parakeet-tdt_ctc-110m` | not stated | English | 7.49 | 5,345 | CC-BY-4.0 | No | **Yes (current)** |
| `parakeet-tdt-1.1b` | older | English | about 7.0 (secondary source only) | not confirmed | — | No | — |

Per-dataset, v2 against the unified model (WER %, lower is better):

| Dataset | v2 | unified | Better |
|---|---|---|---|
| AMI (meetings) | 11.16 | 10.14 | unified |
| Earnings-22 | 11.15 | 11.16 | tie |
| GigaSpeech | 9.74 | 10.05 | v2 |
| LibriSpeech clean | 1.69 | 1.63 | unified |
| LibriSpeech other | 3.19 | 3.11 | unified |
| SPGI | 2.17 | 2.04 | unified |
| TED-LIUM | 3.38 | 3.39 | tie |
| VoxPopuli | 5.95 | 5.77 | unified |

### Verdict

1. **GPU engine: keep `parakeet-tdt-0.6b-v2`.** It beats v3 on English (6.05 against 6.34) and beats the 1.1b model. The only family member ahead of it is the unified model, by 0.13 points on average, and the GPU runtime cannot be shown to load that one today. parakeet.js 1.4.4 is the latest published version and lists only v2 and v3 (`node_modules/parakeet.js/src/models.js`).
2. **v3 stays the multilingual option**, not a replacement. It costs about 0.3 points of English accuracy for 25 languages.
3. **The unified model is a trial candidate for the CPU engine only**, where a ready-made sherpa archive exists. Two things must be settled before it is more than a candidate: the licence is not CC-BY-4.0 and needs reading before redistribution, and its advantage is small enough that only a measurement on real dictation audio can say whether it exists for this app.
4. **The CPU engine is the weakest link on accuracy.** The 110m model is at 7.49 against 6.05 for v2, and the hardest set shows the gap most (AMI 15.88 against 11.16). A 0.6b int8 model on CPU is roughly 620 MB against the small bundled one, so this is a size-and-speed trade that needs measuring, not assuming.
5. **Streaming is the one thing the unified model does that v2 cannot** (6.14 WER at 2 s latency; v2 collapses to 22.83 at 1.12 s). That only matters if live partial text becomes a product goal (`FULL_SCAN.md` area J).

### What is not known, and the measurement that settles it

| Unknown | Measurement |
|---|---|
| Does fp16 change accuracy against fp32? (open since `BRIDGE.md`) | Same WAV set through `--replay`, both quants, diff transcripts, report WER between them |
| Is the 110m CPU model good enough, or is 0.6b int8 worth the size? | Same set through sherpa with each model: WER against reference, time per file at 4 threads on the XPS |
| Does the unified model beat v2 on dictation audio? | Same set, sherpa int8, both models, same machine |
| Can the GPU runtime load an RNN-T export? | A headless probe in the style of `_review/loopback-probe/`; only worth running if the row above shows a win |
| What does int8 cost in accuracy? Publisher WER is for full precision | Covered by the rows above, since they run the int8 files |
| Are the Settings figures true? `SettingsPanel.tsx:26-31` hardcodes "99%", "<300ms" and star ratings | Replace with figures from this harness, or remove them |

### The harness (one small tool answers every row above)

- **Input:** a fixed evaluation set kept outside the release: the 48 numbered sentences in `_review/seam-test-script.md` recorded once on the daily-driver mic, plus a few longer natural dictations, each with a hand-checked reference transcript. Twenty to thirty minutes of audio is enough to separate models that differ by a point; it will not resolve a 0.13-point gap, and the report must say so rather than declare a winner inside the noise.
- **Run:** each file through each engine, model and quant, using the real pipeline (`--replay` for GPU, the sherpa binary for CPU).
- **Output per run:** WER against reference (normalised for case and punctuation, and separately with them), time to text, real-time factor, peak memory or VRAM. One CSV, one summary table, commit sha in the header.
- **Decision rule, fixed in advance:** a model replaces the current one only if it is better on WER by more than the run-to-run spread and no worse on time to text on the slower machine.

### Sources

- https://huggingface.co/nvidia/parakeet-tdt-0.6b-v2
- https://huggingface.co/nvidia/parakeet-tdt-0.6b-v3
- https://huggingface.co/nvidia/parakeet-unified-en-0.6b
- https://huggingface.co/nvidia/parakeet-tdt_ctc-110m
- https://k2-fsa.github.io/sherpa/onnx/pretrained_models/offline-transducer/nemo-transducer-models.html
- https://github.com/ysdede/parakeet.js
- https://arxiv.org/html/2510.06961v1 (Open ASR Leaderboard paper; v2 6.05, v3 6.32)
- `parakeet-tdt-1.1b` figure is from a secondary index (https://benchmarklist.com/benchmarks/open_asr_leaderboard/) and was not confirmed on the live leaderboard.
