# GO — MVP-Echo Toolbar

_Saved 2026-12-15 · branch `dev` at `d87463a` (pushed) · uncommitted: only notes and plans under `_review/full-scan/` (GOALS.md, model-integration-plan.md, model-landscape-2026-12.md, architecture-audit.md, goal-plan.md, TODO.md, mm3/*)_

## Mission
A local, private voice-to-text toolbar for Windows that is the best in the industry for speed, reliability and ease of use on CPU and GPU.

## Goal now
Ship a 3.2.0 Windows test build in which every model in the 2026 top five (Cohere Nano, Fluid Speech Pro, Redux, Phonon, Whistle) plus the current models can be picked for CPU or WebGPU, the choice persists with no re-download, and a live-transcribe mode has its own keybind. Then the maintainer tests each model on both PCs.

## Next step
Type the maintainer's `/goal complete Step 1 in _review/full-scan/GOALS.md, showing every done-check with its real output; or stop after 60 turns`. Step 1 has the team, scope and 10 done-checks. Step 2 (deploy) follows.

## After that
1. `/goal complete Step 2 in _review/full-scan/GOALS.md, showing every check with its real output; or stop after 15 turns` — commit, push `dev`, Windows build.
2. Windows tests per model, CPU and GPU, plus `[timing]` baseline — `status-3.2.0.md` § "Windows checks"; `model-integration-plan.md` § 6 (P0 probe).
3. Corrections C1-C9 not covered by Step 1 — `architecture-audit.md`.

## State
- 3.2.0 code is committed and pushed (`32f1dec`); the last Windows build run passed only for the earlier `1ca6776`. The 3.2.0 code has not been built on Windows. Full check last: 1015/1015 (one unexplained flaky run, C9).
- Decided: no automatic engine selection, the user's choice is final (C3). Defaults do not change.

## Open decisions
- `model-integration-plan.md` § 7 D1-D5 (recommendations: show unavailable models collapsed, upgrade sherpa only if the probe needs it, accept one visible download for browser-cache users, GitHub mirror default, Fluid fp32 experimental). Step 1 assumes the recommendations unless the maintainer says otherwise.
- `claude-docs.patch` (CLAUDE.md fixes) and new wording approval; installer or portable; keep or drop the linear resample fallback.

## Read first (only what the next step needs)
- `_review/full-scan/GOALS.md` — the steps and checks.
- `_review/full-scan/model-integration-plan.md` — the plan to extend.

## Rules that bite
- Commit and push to `dev` are approved for 3.2.0 only inside Goal Step 2; never release, never touch `main`. If a permission is denied, stop and tell the maintainer.
- `grep` here is an indexed override; use `/usr/bin/grep -rn` for literal text.
- Nothing new is default until a Windows log shows it working; say "not verified on Windows" otherwise.
- Bottom line first, short replies, one clear ask with a traffic light.

## Parked
- Native (non-Electron) runtime — `FULL_SCAN_PLAN.md` § "Phase 9".
- BRIDGE #10 (CDN fetch of the ORT wasm) — Step 1 serves ORT wasm locally per the plan.
