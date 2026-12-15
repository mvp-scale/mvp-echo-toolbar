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
