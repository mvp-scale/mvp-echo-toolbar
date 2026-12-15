# TODO — the one tracking list

Status: DONE (tests pass on Linux, not proven on Windows) · NOW · NEXT · YOU (needs the maintainer).
Detail: `status-3.2.0.md`, `../../FULL_SCAN.md`. Update this file when an item changes state.

| # | Item | Status |
|---|---|---|
| 1 | Test gate (A) | DONE |
| 2 | Endless waits and retry loops (B) | DONE (audio-capture and non-init waits: #10) |
| 3 | Crashes, recordings, config, CPU/remote (D, E, H, I) | DONE in part |
| 4 | Failure states and feedback (C, F) | DONE in part (no volume/mute) |
| 5 | Package trim, cleanup, version 3.2.0 (G, K) | DONE in part |
| 6 | GPU fallback when fp16 fails at session creation (HIGH, regression) | DONE |
| 7 | Clipboard failure evicts an older kept recording | DONE |
| 8 | Wrong retry message when GPU is unusable | DONE |
| 9 | Close the 4 test gaps from the drift audit | DONE |
| 10 | Remaining unbounded waits (audio capture, non-init IPC) | DONE |
| 11 | Lost hotkey presses (MP-05) | DONE |
| 12 | Off switches for unproven on-by-default behaviour | DONE |
| 13 | Review of #6-#12, full gate | DONE (ready for a Windows test build) |
| 14 | Commit, push, Windows build | YOU |
| 15 | Windows checks and timings on both machines | YOU |
| 16 | Mic recovery on by default (CW-03), from Windows logs | after #15 |
| 17 | Startup self-extract (MP-01): installer or portable | YOU |
| 18 | Approve new wording and `claude-docs.patch`; keep or drop the linear resample fallback | YOU |
| 19 | Skipped: API key storage, ffmpeg hop, sidecar prewarm, proxy/certificates, old libraries (volume/mute now DONE) | later |
| 20 | New features (J); native runtime probe | parked |
| 21 | Final review leftovers, 3-Sonnet team, review, review fixes | DONE (last fix round not separately reviewed) |
| 22 | Wire in improved CPU and WebGPU models: research and design (`model-wiring-plan.md`), then harness trial | DONE (research: `model-wiring-plan.md`) |
| 23 | MM3 follow-ups: drill D (config) and E (init gate), then recheck A (fp16 clock case) | NEXT |
| 24 | Model registry refactor (plan phase 2): one data row per model, no model names in code; tests on Linux | PROPOSED (needs your go) |
| 25 | Zero-code Windows probe: official sherpa archives (v2-int8, Ultra, 110m transducer) with the bundled exe | YOU (both PCs) |
