# GO — MVP-Echo Toolbar

_Saved 2026-11-27 · branch `dev` at `1ca6776` · all 3.2.0 work uncommitted · todo list: `_review/full-scan/TODO.md`_

## Mission
A local, private voice-to-text toolbar for Windows that is the best in the industry for speed, reliability and ease of use on CPU and GPU.

## Goal now
A 3.2.0 Windows test build, checked on both machines with logs and timings.

## Next step
Commit 3.2.0, push `dev` and run the Windows build once the commit block is cleared — `_review/full-scan/status-3.2.0.md` § "Commit and test build".

## After that
1. Run the Windows checks and record timings — `_review/full-scan/status-3.2.0.md` § "Windows checks"; `FULL_SCAN_PLAN.md` § "Phase 0".
2. Fix what the logs show, plus open items — same file § "Open after the last round".
3. Gate or verify unproven behaviour, then release — same file § "Before a public release".

## Open decisions
- Commit/push/build: auto mode denied it — blocks: next step · recommendation: run the commands yourself or add a permission rule.
- Apply `claude-docs.patch` — blocks: nothing · recommendation: apply after reading.
- Linear resample fallback — blocks: release · recommendation: keep for the test build, check logs.
- New wording; installer or portable — blocks: public release wording; startup work only.

## Read first (only what the next step needs)
- `_review/full-scan/status-3.2.0.md` — state, commands, gaps.

## Rules that bite
- Never commit or push without Corey saying so. Work on `dev`. Never push `main` by hand.
- If a permission is denied, do not work around it.
- `grep` here is an indexed override; use `/usr/bin/grep -rn` for literal text.
- Nothing new ships on by default until a Windows log shows it working (`BRIDGE.md` § "The expensive lessons").
- Bottom line first, short replies, one clear ask with a traffic light.

## Parked
- Native (non-Electron) runtime — until phases 0 to 8 are done. `FULL_SCAN_PLAN.md` § "Phase 9".
- Model change — revisit only with harness data. `FULL_SCAN_PLAN.md` § "Model refresh".
- BRIDGE #10 (CDN fetch of the ORT wasm) — blocked upstream.
