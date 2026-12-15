# GOALS — read the step you were told to, do it, and show every check

How to use: the maintainer types `/goal` with a one-line pointer to a step here. A separate checker model reads only the conversation, so for every check below, run the command and show its real output in the conversation. A claim without output does not count. Stop at the turn limit and report what is left.

Standing rules (both steps): the maintainer approved commits and pushes to `dev` and the GitHub Windows build for 3.2.0 (2026-12-15). Never release, never touch `main`, never push `main`. Defaults do not change (current GPU v2 and bundled CPU 110m stay the defaults). A failed or aborted anything never deletes a working model. Raw PCM only. No dictated text in logs. Windows claims need a Windows log; say "not verified on Windows" otherwise. Use `/usr/bin/grep -rn` for literal search. Plans and facts: `model-integration-plan.md`, `model-landscape-2026-12.md`, `2026-model-candidates.md`, `architecture-audit.md` (corrections C1-C9; C3 is decided: no auto-selection, the user's choice is final).

## Step 1 — build and validate on Linux (turn limit 60)

Scope: make every model in `2026-model-candidates.md` (Cohere Transcribe 2 Nano, Fluid Speech Pro, Parakeet Redux, Phonon 2.5 English, Cactus Whistle) pluggable and selectable alongside the current models, for both CPU and WebGPU, plus a live-transcribe mode with its own keybind. Do not tiptoe: every model gets a registry row, an adapter and a Settings entry. Where its runtime cannot be proven here, the adapter still exists, the row says which runtime it needs and what is verified, and it is labelled experimental or unavailable honestly.

Team: (1) an Opus agent (`o4`) extends `model-integration-plan.md` with a per-model loader table covering all five and a live-transcribe and second-keybind design, before any code; (2) Sonnet workers (`s3`) build in waves with disjoint file ownership as in the plan's work packages (registry and install records; downloader and store; engine and adapters; main IPC and preload; renderer; Settings; live transcribe and shortcut; mirror and notice scripts); (3) a Haiku or Sonnet pass runs MM3 `class` checks per area (requests in `mm3/`, dry-run first) and cites run ids; (4) an Opus review at the end; correct every must-fix finding and re-check. Save a restore copy of changed files to /tmp before each wave. Update `TODO.md` as items change.

Done checks, each shown with output:
1. `model-integration-plan.md` has the per-model loader table (all five) and the live-transcribe/keybind section. Show the headings with `/usr/bin/grep -n '^## ' model-integration-plan.md`.
2. Registry: `/usr/bin/grep -c` shows a row for each of the five plus the current CPU, GPU and remote entries; a test fails if any model id or file name appears in code outside the registry (show the test passing).
3. Persistence: a test shows that a relaunch with the model files on disk and a saved choice makes zero downloads and zero network fetches for the model; a test shows the saved choice survives restart for each engine group.
4. Settings picker lists CPU, WebGPU and server URL groups with install, cancel, remove and state chips; show the test names.
5. Live transcribe: a second global shortcut (separate from Ctrl+Alt+Z, registered through the existing hotkey verification and failure path) starts and stops live transcription; rolling-chunk logic with tests; the final text goes to the clipboard on stop as today; show test names and results. Batch dictation behaviour is unchanged (existing tests still pass).
6. `git diff --stat -- mvp-echo-toolbar/package.json` and `/usr/bin/grep '"version"' mvp-echo-toolbar/package.json package.json` show version 3.2.0.
7. `npm run gate` output shown with exit 0; test count at least 1015 plus the new tests; run it twice and show both.
8. MM3: one run id per area (registry/persistence, adapters/loaders, Settings, live transcribe), no unexplained fail; any fail is read against the code and explained.
9. Opus review report shown, with zero must-fix findings remaining after corrections (list each finding and its fix).
10. Update `status-3.2.0.md` and `TODO.md`; list what is experimental, what needs which Windows test.
Do not commit inside Step 1 (Step 2 commits). Show `git status --short | wc -l` at the end.

## Step 2 — deploy (turn limit 15)

Precondition: Step 1's checks were shown. Then:
1. `git add .dev-only package.json mvp-echo-toolbar`, commit with a clear message, `git push origin dev`. If auto mode blocks it, stop and tell the maintainer; do not work around it.
2. `gh auth switch -u mvp-scale` if needed, then `gh workflow run build-electron-app.yml --ref dev`. Watch it with `gh run watch <id> --exit-status`.
3. Show `gh run view <id>`: the gate job passed, the build job passed, and the artifact name (it ends with the commit sha). Show the test count from the gate job log.
4. No release, no `main`. Report the artifact name and download command: `gh run download <id> -n <artifact-name> --dir <new empty dir>`.
5. Give the maintainer the Windows test list: each model on CPU and on WebGPU (install, select, dictate, quit and relaunch with no download, offline relaunch), live transcribe on both PCs, `--diag` logs kept, timing lines recorded.
