# GO — MVP-Echo Toolbar

_Saved 2026-12-19 · branch `dev` pushed · 3.2.11 built by GitHub (run 50453578375) · paths relative to this folder_

## Mission
A local, private voice-to-text toolbar for Windows that is the best in the industry for speed, reliability and ease of use on CPU and GPU. Why: dictate into any window (cmd, browser forms, Windows apps) with models that run on his PC.

## Goal now
He tests `dist/MVP-Echo Toolbar 3.2.11.exe` on his PC and collects feedback.

## Next step
Collect his feedback; fix when he says the review is done.

## Next version
- (empty)

## Open
- Public release (Release to Main, then GitHub Release) waits for his word.
- Windows: a cancelled download left a `.part` once in CI (cause unknown; the test now reports it).

## Watching (his call: change nothing, learn as we go)
- Models and picker stay as they are; users hide what they do not want.
- Live Parakeet v2: sentence breaks at pauses, "mission critical" missing once, slow on CPU (~0.9 s per pass). Redux weakest in one reading. Models format numbers differently.

## Unproven (needs his PC)
- Nemotron runs live on his PC (seen 2026-12-18; spells numbers out; speed/VRAM not measured). Mic mute/sleep, pop-up notices on the portable exe, batched Redux on a real GPU.
- Logs: no file unless `"logging": true` in app-config.json; otherwise Debug → Save log (writes to Downloads).

## Rules that bite
- No guessing: official docs plus real production examples first.
- Commit/push only on his word; `gh auth switch -u mvp-scale` first; exe into `dist/`; bump 3.2.x in BOTH package.json on a build.
- Search rules and MM3 guidance: `../CLAUDE.md` and `../AGENTS.md`. Do not run `git stash`.
- Bottom line in 2-4 lines, one traffic-light ask at the top.
