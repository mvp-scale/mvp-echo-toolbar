# 3.2.0 status — 2026-11-27

## Evidence
- Last gate: 1015/1015, typecheck and build OK, Linux (rerun by the controller after the last fix round).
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
