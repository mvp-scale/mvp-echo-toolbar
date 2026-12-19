# GO — MVP-Echo Toolbar

_Saved 2026-12-18 · branch `dev` at `46d759b` (3.2.8, not pushed) · paths relative to this folder_

## Mission
A local, private voice-to-text toolbar for Windows that is the best in the industry for speed, reliability and ease of use on CPU and GPU. Why: dictate into any window (cmd, browser forms, Windows apps) with models that run on his PC.

## Goal now
He tests `dist/MVP-Echo Toolbar 3.2.8.exe` on his PC and collects feedback for the next version.

## Next step
Collect his feedback into the list below; fix when he says the review is done.

## Next version (refined 2026-12-19)
1. Numbers a person reads are rounded (no long decimals on milliseconds).
2. Footer is one compact line: model, CPU or GPU, state.
3. Settings file re-read up to three times per key press (log clutter).
4. Harmless engine warnings logged as errors.
5. Some error notices show only on the tray icon, not in the toolbar.
6. Logging (approved 2026-12-19): no log file unless `logging: true` in config. Console (Debug → Open console) shows only start-up, one line per dictation, state changes, errors; no periodic heartbeat. Last few hundred detail lines kept in memory, with a Save log button on Debug. Never any spoken text.
- Works well: overall; live typing into the command prompt.

## Watching (his call: change nothing, learn as we go)
- Models and picker stay as they are; users hide what they do not want.
- Live Parakeet v2: sentence breaks at pauses, "mission critical" missing once, slow on CPU (~0.9 s per pass). Redux weakest in one reading. Models format numbers differently.

## Unproven (needs his PC)
- Nemotron runs live on his PC (seen 2026-12-18; spells numbers out; speed/VRAM not measured). Mic mute/sleep, pop-up notices on the portable exe, batched Redux on a real GPU.
- Log: `%TEMP%\mvp-echo-toolbar-debug.log`

## Rules that bite
- No guessing: official docs plus real production examples first.
- Commit/push only on his word; `gh auth switch -u mvp-scale` first; exe into `dist/`; bump 3.2.x in BOTH package.json on a build.
- Search rules and MM3 guidance: `../CLAUDE.md` and `../AGENTS.md`. Do not run `git stash`.
- Bottom line in 2-4 lines, one traffic-light ask at the top.
