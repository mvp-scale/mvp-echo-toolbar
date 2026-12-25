# GO — MVP-Echo Toolbar

_Saved 2026-12-25 · branch `dev` · 3.2.20 released, exe in `dist/` · paths relative to this folder_

## Mission
A local, private voice-to-text toolbar for Windows that is the best in the industry for speed, reliability and ease of use on CPU and GPU. Why: dictate into any window (cmd, browser forms, Windows apps) with models that run on their own hardware.

## Now
1. **3.2.19: the live line** (owner, 23 Dec: "the new enhancement works really well ... make this the latest version"). One thin line for both keys, anywhere on screen, the taskbar included. **Published 23 Dec as the latest release** (GitHub run 51359546952, built from `dev` `49119ec`; tag `v3.2.19` on `main` is the same code without the private files). The gate could not pass on `main` until `6b0bb48`; the next release builds with `--ref main`.
   - Intent and rules: `_review/full-scan/panel-v2/ONE-LINE-PLAN.md`; why the taskbar works as it does: `CONSENSUS.md` beside it.
   - Code: `app/main/live-panel-state.js` (what it says; `signal()` mirrors the toolbar icon), `panel-bounds.js` (places; height = lines of text), `live-panel-window.js` (`seat()` = staying on the taskbar), `inject/taskbar-win32.js`, `live-finish.js` (leftover words), `app/renderer/app/panel/`.
   - Local Windows test exe: `scripts/build-win-local.sh` (about 3 min). Real-window check here: `scripts/panel-check-main.js`.
2. **3.2.20: "uh" and "um" are removed everywhere, no setting** (`app/stt/filler-words.mjs`). **Published 25 Dec as the latest release** (GitHub run 51739028394, built from `main` `f863416`). Not yet confirmed by the owner on Windows with real speech. Why this list, the 25 features users want, and two likely faults (held record key, wrong welcome text): `_review/research/dictation-features-2026-12.md`.
3. **Known limits, not bugs:** pausing sees windows, not browser tabs or fields; a window opened over the line's place in the taskbar is covered by it; the line is under Start and Search while they are open. Unproven: the owner's jump to another virtual desktop (the tray popup is now a tool window); 125 and 150 % scaling.
4. **On hold, ask:** a Fable plan and review workflow for polish. **Do not open browsers or start page servers without asking.**
5. `scripts/app-check.mjs` has 7 failures on this machine, the same on `f644f8a` (model rows).

## The home server (this machine, RTX 3090)
- Running in Docker: `http://192.168.1.169:20300`, Parakeet v2 fp16, key in `../mvp-echo-toolbar-docker/keys/api-keys.json` (never commit or print it). Plan and results: `../mvp-echo-toolbar-docker/BUILD-PLAN.md`.
- Best on 45 real-speech clips: v2 fp16, 2.06 % word errors, no lost blocks.
- **Ask first:** delete the four losing models from the `mvp-echo-models` volume (BUILD-PLAN part 2e), and make fp16 the default in `.env.example`. Not deleted yet: the owner was still trying models.
- Not tested: a reboot of this machine. `mvp-asr-lab` and `rda-ui` containers were stopped by the owner.
- Colab: postponed. Its terms forbid remote proxies; at most a watched demo.

## Open
- First recording after the standby time (30 s) can still wait up to 2 s in a quiet room. The log now has `capture-ready ... firstSound=`; tune from the owner's logs, never blind (past bug: lost first words). Until then: Microphone standby 5-10 min.
- A shorter standby time only applies after the current wait or the next recording.
- Context7: the connector hit its monthly limit on 25 Dec; `npx ctx7` works.
- One test fails on this machine only: the bundled 110M model file is not here (CI has it).

## Unproven (needs the owner's PC)
- 3.2.16: second recording starts at once; Bluetooth headset; wake from sleep; accuracy in a noisy room.
- Older: Nemotron GPU speed, pop-up notices on the portable exe, batched Redux on a real GPU.

## Rules that bite
- No guessing: official docs plus real production examples first. Short, plain answers; mock up UI before building it.
- **Iterate locally, GitHub at the end** (owner, 22 Dec): bigger changes get quick local runs; the GitHub build comes last and is the only exe that is released. Local Windows test exe: `scripts/build-win-local.sh`. The UI already runs here with `node_modules/electron/dist/electron --no-sandbox --ozone-platform=headless --disable-gpu`.
- Commit/push only on the owner's word. GitHub builds need the `mvp-scale` gh account.
- Search rules and MM3 guidance: `../CLAUDE.md` and `../AGENTS.md`. Do not run `git stash`.
