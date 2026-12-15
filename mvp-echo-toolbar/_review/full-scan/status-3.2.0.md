# 3.2.0 status — updated 2026-12-15 (Step 1 of GOALS.md)

## Evidence
- Last gate: see "Step 1 (2026-12-15)" below (Linux, uncommitted). Before Step 1: 1015/1015 at `32f1dec`.
- The 3-Sonnet round was reviewed (no test-build blocker). The fixes after that review have no separate review.
- Last Windows build: `1ca6776` only (391/391). Nothing after it has run on Windows.
- No speed or reliability measurement on Windows yet (`FULL_SCAN_PLAN.md` § Phase 0 baseline).

## Commit and test build (blocked by auto mode; run from the repo root)
    git add .dev-only package.json mvp-echo-toolbar
    git commit -m "3.2.0: reliability fixes from the full scan"
    git push origin dev
    gh workflow run build-electron-app.yml --ref dev

## Open after the last round (none known to block a test build)
- fp16: a false verdict is still possible until fp16 has loaded once under this build (no marker is seeded on
  upgrade). With a marker, a real breakage takes 3 occasions 12 h apart (at least 24 h) to reach fp32.
- Hub fallback needs 2 connect timeouts per file (about 5 min if only our own timers fire); a host that answers
  then goes silent never falls back.
- "refused"/"nothing heard" cues are still dropped while another cue plays.
- Resample fallback aliases (maintainer's decision). Interrupted-audio 3 s limit and Chromium error wording assumed.
- `--diag` leaves dictation WAVs in `%TEMP%\mvp-echo-audio` after diag is off.

## Before a public release: Windows log, or off
Switches and risks: `switches.md` (`--no-automatic` turns all off). Not switched: listed there.
CW-03 stays unfixed by default (mic recovery is opt-in); MP-01 (self-extract) is not fixed.

## Left unfixed
- A few waits are deliberately unbounded. A lost hotkey press is detected, not recovered (MP-05).
- API key is plaintext (`safeStorage` not done). Volume/mute added (UX-12).
- H skipped: ffmpeg hop, sidecar prewarm, proxy/certificates (EN-14), `node-fetch`/`form-data`.
- Package trim saved about 445 KB; startup not measured. Dead IPC channels not removed.
- fp16 files are never auto-pruned.

## Windows checks
Run with `--diag`, keep the `[timing]` lines, both machines:
- First launch and first model download; cold and warm dictation; GPU/CPU switching, also mid-load.
- Jabra chirp; sleep/resume; unplug mid-sentence (over 2 s in: text reaches the clipboard unprompted).
- Offline launch (3 load attempts, then quiet; recovers online); interrupted and slow download.
- Kill the GPU process; kill the capture renderer; quit during download and during CPU transcription.
- No `shader-f16` machine: no fp16 download. One run with `--no-model-store`.
- Silence, muted and blocked mic, double press, hotkey taken by another app.
- Config saves with Defender on; remote bare-host URL; no dictated text or tokens in the log.

## Awaiting the maintainer
- `claude-docs.patch` (this folder): fixes to `CLAUDE.md` and `.claude/rules/*`. Needs approval.
- New user-facing wording (see `app/renderer/app/state-signal.ts` and `tray-flash.ts`).
- Installer or portable (`FULL_SCAN.md` § "Open decision").

## MM3 checks on the committed code (32f1dec), 2026-12-15
Model-written verdicts: extra evidence, not proof. Requests in `mm3/`. All 12-question `class` runs, quick depth.
| Run | Area | Gate | Reading |
|---|---|---|---|
| MM3-0003 | fp16 verdict | unsure | clock-change question unsure (0.42), matches the known clock edge case |
| MM3-0006 | model files | unsure, escalate | availability unsure; "looks irreversible, don't act alone" is a generic note on the word "deletes" |
| MM3-0001 | kept recording | fail, split | answered no on "clears only its own job" (0.31) and yes on "later copy failure can replace" (0.74); the code (recording-job.ts:186,190) contradicts the first and the second is true only when the older one is a spare. Own reading |
| MM3-0004 | config | fail (severity critical, p 0.49) | old-key question 0.60 yes; code scrubs old keys (atomic-json.js, scrubDamagedCopy). Own reading; drill to settle |
| MM3-0002 | init gate | unsure | deadlines question 0.55 |
| MM3-0005/0007 | quit | 0005 fail on a bad scope (quit code is in main-simple.js, not in the files sent); rerun 0007 unsure, only "kills every tracked process" 0.55 |
Next: drill D and E; MM3-0005 is stale.

## MM3 on model pluggability (2026-12-15)
- MM3-0008 (CPU engine layer): interface exists and both adapters follow it (0.98 / 0.77 / 0.68), but the model is fixed in code: folder name 0.98, command line for one model type 0.93, one model file name 0.92. Gate fail; "fix before adding models" 0.67.
- MM3-0009 (GPU model path): file list is a data table (0.83), injectable (0.94), cache keys include the model name (0.98). Model id fixed in the worker 0.93, only variants of one model 0.95, no hash check 0.03, size check 0.92. Gate fail.
- Own grep: model names are written in `inference-worker.ts`, `model-cache.ts`, `model-store.js`, `local-model-manager.js` and `SettingsPanel.tsx`.

## Step 1 (2026-12-15): model picker, five new models, live transcribe — Linux only, uncommitted
Evidence: `npm run gate` exit 0 twice, 1584/1584 (baseline 1015). Review: `step1-opus-review.md` (2 must-fix, 8 should-fix; M1, M2, S1-S7 fixed with regression tests (S3 and S1 closed in a last round, probes re-run: M1/M2 no longer reproduce)). MM3: 0014 fail (misread, `sweepParts` is out of the range sent; code at `model-installer.js:172-176` removes only `.part`), 0015 unsure, 0016 pass, 0017 unsure (the unsure items are decisions and three low-scored questions, each read against the code: no defect). **None of this has run on Windows.**

What exists: registry `app/stt/model-registry.json` (12 rows: the 2 current models plus the 5 requested on CPU and WebGPU; remote-server models stay server-owned, listed in the picker's Server group, not registry rows), install records `installed.json`, installer (queue, cancel, remove, verify), `model:*` IPC, per-loader adapters, Settings picker (CPU / WebGPU / Server, chips, Experimental confirm), local ORT wasm, live transcribe on **Ctrl+Alt+Shift+Z** (stitched chunks, clipboard on stop), `scripts/mirror-model.mjs`, `gen-notice.mjs`, `eval-models.mjs`.

Model status (from the registry; detail `model-integration-plan.md` § 3b):
| Model | CPU | WebGPU | What blocks `ready` |
|---|---|---|---|
| Fluid Speech Pro | experimental (sherpa transducer) | experimental (fp32 only, 2.67 GB) | sherpa must load it as TDT (encoder metadata `url` must contain `tdt`, Context7 sherpa docs); int8 accuracy; fp32 needs a big GPU |
| Parakeet Redux | experimental (sherpa transducer; per-file names/bytes assumed, null) | unavailable (no ONNX) | file names and sizes; int8 WER |
| Phonon 2.5 English | unavailable (no sherpa-compatible export) | experimental (parakeet.js, community export) | loads under parakeet.js 1.4.4 / ORT? WER 7.05 vs v2 6.93 |
| Cohere Nano | unavailable (needs sherpa after v2.0.4) | unavailable (needs Earshot-style loader) | new runtime |
| Whistle | unavailable (Cactus runtime) | unavailable (own loader) | new runtime |

Experimental rows have no GitHub mirror yet, so they download from their pinned Hugging Face revision when one is recorded, otherwise Install is refused with "not mirrored yet" (`npm run mirror-model` fills it in). Hashes (`sha256`) are null for every new row, so nothing new is hash-checked; file sizes are recorded after the first install.

Not verified, needs Windows (Step 2 list): each model install, select, dictate, quit, relaunch with no download, offline relaunch (CPU and WebGPU); ORT wasm loading from the asar offline; live transcribe on both PCs and the shortcut not colliding with other apps; fp32 Fluid on the 3090 and the 1650's 4 GB; sherpa transducer load of Fluid and Redux with the bundled 1.12.x exe; `[timing]` lines.
Known and accepted: machines without WebGPU that hold v2 fp32 in IndexedDB re-download once into the store (S8); no per-model `live` field in the registry yet (live defaults to text chunks, refuses WebGPU main-side relay); `gen-notice` not wired into the build; `eval-models` has no real transcribers; `engine-manager.listModels` and the `engine:list-models` row in `ipc-deadlines.ts` are dead.
