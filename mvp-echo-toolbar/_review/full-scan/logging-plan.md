# Logging and Debug: research, not implementation (final enhancement, after switching is stable)

Written 2026-12-15. Marks: **V** = read from code by a researcher (file:line) · **C7** = Context7 docs (electron-log) · **A** = my assumption.
Maintainer's ask: a log-level choice in Settings (minimal → full trace) instead of launch flags; the Debug view shows the log, not the whole console; every model call names its model; no flags needed to see what is happening.

## 1. What exists today
| Item | Fact |
|---|---|
| Log core | One hand-rolled file, `%TEMP%\mvp-echo-toolbar-debug.log`, async queue, 5 MB cap that truncates to the last 2.5 MB. **No levels, no library.** V logger.js:5-113 |
| Volume | About 480 call sites: main-simple.js 80, CaptureApp.tsx 41+18 warn+14 error, engine-manager.js 39, AudioCapture.ts 29, model-ipc.js 22. All go to the file and the console. V census |
| Debug button | Opens a detached DevTools window on the hidden capture renderer; it never shows the log file. V PopupApp.tsx:211, main-simple.js:1475-1481 |
| `--diag` / `MVP_DEBUG` | The only logging flag: diagnostics file + dictation WAV dumps. V main-simple.js:37 |
| Always-on renderer lines | `ilog` (metrics only) go to the file with no flag. V diag.ts:38-42 |
| Other flags | About 20 reliability off-switches (`--no-…`, `switches.md`), `--coi`, `--sab`, `--replay`, `--no-model-store`. `--no-coi` is a stale comment no code reads. V |
| Dictated text in logs | None found; only lengths and counts. V (variables named text/transcript/result only) |
| Model named in a line | Selection, load, install lines have the model id. **Transcription result/done/fail lines do not** (CaptureApp.tsx:720,731,767,771; engine-manager.js:602,657; remote-adapter.js:166; whisper-remote.js). V |
| Fresh install engine | CPU `local-fast`, not GPU (engine-state.js:36,70; engine-manager.js:262). V. This conflicts with "always GPU if present": a **decision**, see §5 |

## 2. Industry practice (C7, /megahertz/electron-log)
- Levels: error, warn, info, verbose, debug, silly. File and console transports take **separate** levels (`transports.file.level`, `transports.console.level`); a level can be changed at runtime by assigning it; renderer logs reach main over IPC (`log.initialize()`).
- Our need is only the level model, not the library. **Recommendation A:** keep the hand-rolled logger and add the level filter in `logger.js` (about 40 lines: `log.error/warn/info/debug`, one numeric threshold, same async queue). Adopting electron-log is the alternative (cost: dependency, migration of ~480 call sites, CI lockfile drift risk noted in CLAUDE.md).

## 3. Proposed design
| Setting (Settings → Logging, one dropdown) | Shows | Typical content |
|---|---|---|
| Errors | error | failures only |
| Warnings | + warn | recoveries, GPU lost, no frames |
| **Normal (default)** | + info | **which model handled each call**: selected, loaded, switched, installed, and one line per dictation `model=<id> engine=<cpu/gpu/remote> chars=N rec=…s proc=…s` |
| Detailed | + verbose | per-step timings, download progress milestones, retry decisions |
| Full trace | + debug | everything that exists today: chunk sizes, ffmpeg args, wasm/ORT lines, live-chunk lines |

- **Persisted** in app config (like other settings), applied immediately without restart; renderer reads it through the existing `diag:enabled`-style IPC. Replaces `--diag` as the way to turn diagnostics on; the flag stays as an override.
- **Debug button** opens a small in-app log view (tail of the file at the chosen level, copy and "open folder" actions), not DevTools. DevTools stays as a secondary "Open console" entry.
- **Dictation WAV dumps** stay a separate, explicit toggle under Full trace, labelled "saves your recordings to disk" (privacy). Never implied by a level.
- Log lines keep the rule: no dictated text, ever; at every level.

## 4. Where it goes (files, smallest first)
1. `app/main/logger.js`: levels + threshold + `setLevel()`; `log()` stays as an alias for info so nothing breaks.
2. Mechanical retag pass using the census buckets: per-chunk/per-frame chatter → debug (AudioCapture.ts:360,1024,1087; engine-manager.js:552,657,960,1145; whisper-remote.js:251,325; live-ipc.js:200); lifecycle → info (engine-manager.js:189,752; local-sidecar-adapter.js:248; webgpu-bridge-adapter.js:230; model-ipc.js:335; CaptureApp.tsx:233,1061); warnings and errors to warn/error (the census lists).
3. Add `model=<id>` to the transcription done/fail lines (CaptureApp.tsx:720,731,767,771; engine-manager.js:602; remote-adapter.js:166; use-live-transcribe.ts:404).
4. `app/main/lifecycle.js` config key `logLevel` (sanitized, default `info`), `PopupApp.tsx`/`SettingsPanel.tsx` dropdown, `debug:open-devtools` → log view IPC, preload allowlist.
5. Console forwarding (CaptureApp.tsx:551-564) goes through the level filter so the renderer console stops mirroring everything.
6. Tests: level filter unit tests; a golden test that Normal output for one dictation is ≤ 6 lines and names the model; a leak test (no `text` in any level); config sanitize test; log-view IPC contract test.

## 5. Decisions for the maintainer (with recommendation)
1. Default level: **Normal**. 
2. Fresh install on GPU when WebGPU works, CPU otherwise? Conflicts with the earlier "defaults unchanged / user's choice is final". It is not auto-switching a saved choice, only the first-run default. Recommend **yes, decided after the switching work proves GPU↔CPU cleanly**.
3. Retire the `--no-…` reliability switches from the UI: keep them as hidden advanced flags (documented in `switches.md`); only `--diag` is superseded.

## 6. Not verified
`_migrateLegacyConfigs` (may land upgraded installs on GPU), whether all `console.log` in CaptureApp is forwarded (L556), `.claude/docs` content, and the exact size of a Normal-level log. Nothing here was run.
