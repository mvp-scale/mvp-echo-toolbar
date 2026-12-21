# GO — MVP-Echo Toolbar

_Saved 2026-12-21 · branch `dev` pushed · 3.2.15 released on GitHub (run 50857881209) · paths relative to this folder_

## Mission
A local, private voice-to-text toolbar for Windows that is the best in the industry for speed, reliability and ease of use on CPU and GPU. Why: dictate into any window (cmd, browser forms, Windows apps) with models that run on his PC.

## Goal now
He uses 3.2.15 (one model for Recorded and Live; Nemotron in both) and collects feedback.

## Next step
Collect feedback; fix when he says the review is done.

## Open
- Nemotron Recorded speed is measured on CPU only (about 0.46x real time; 1 star); GPU speed unmeasured.
- Batched Nemotron windows were 1.7x faster than separate windows but changed the text; not enabled.
- `main` branch not updated (releases are cut from `dev` commits).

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
