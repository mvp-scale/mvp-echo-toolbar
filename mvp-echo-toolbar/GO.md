# GO — MVP-Echo Toolbar

_Saved 2026-12-22 · branch `dev` · 3.2.16 pushed (`de9b3da`), Windows test build done (GitHub run 51178277551, all tests green), exe in `dist/` · paths relative to this folder_

## Mission
A local, private voice-to-text toolbar for Windows that is the best in the industry for speed, reliability and ease of use on CPU and GPU. Why: dictate into any window (cmd, browser forms, Windows apps) with models that run on their own hardware.

## Now
1. **3.2.16 works on the owner's PC** (22 Dec: "everything seems to work fine"): external dictation and Live Transcribe reach the server, 0.2-0.3 s each. Only complaint: the live preview jumps back to the right on every start and stop. Not released publicly yet; ask.
2. **NEXT: build the live panel as a local test build, 3.2.17** (owner, 23 Dec: "the only way to really do this well is to build it locally... I'll test it out and then we'll see"). The look is not finally approved: the build is how they judge it. Mockup: `_review/full-scan/mockups/live-panel-win11.html` (picture beside it, `.png`; serve it on port 8899). Earlier `live-panel.html` and `live-preview-window.html` were rejected or replaced.
   - **Why:** live typing follows the focus (`live-typer.js`), so words land in whatever window is clicked next. The panel is a safety light first (live is on, which app gets the words, Stop) and a text view second. Settings stay in the tray popup.
   - **Design:** a solid accent bar 12 px above the taskbar at the clock end, with a voice level meter on its edge; expands upward to a card; Ctrl + wheel and A-/A+ change the text size; drag anywhere, snaps with a visible outline, stays put. Switching windows pauses typing, never listening: amber, "Paused - 11 words waiting", words typed on return or after "Type in <app>". Stop while paused copies the waiting words. Leaves 4 s after a normal stop.
   - **Reviews:** first round noticing 4/10, looks 8, realism 5; all findings fixed, 99 checks pass. The fixed version was not scored again.
   - **Facts for the build:** `_review/full-scan/research/win11-look.md` and `taskbar-tie-in.md`. Risky in Electron: growing upward (one `setBounds`, no animation), the outline (needs a second window), app icon (only the process name today), drag and clicks on a `focusable:false` window. Holding Ctrl pauses typing (`live-typer.js:308`), and over 2 s at the end leaves the last words untyped.
   - **Limits:** a tab change inside one browser window is not seen. Idea to test: the window title changes with the tab. Windows silently blocks typing into administrator apps, so warn.
   - **Order:** (1) see if this Linux box can make a Windows test exe at all (see Rules); if not, say so at once and use a GitHub test build. (2) Revise `_review/LIVE-PREVIEW-PLAN.md` to this design (window mechanics and section 0 still hold; goal, x and after-stop text do not) and have it reviewed briefly. (3) Build it with tests first, Sonnet helpers on separate files. (4) Run it here headless and look at screenshots. (5) Give the owner the exe and a short list of what to try. No commit or push without their word.
   - **What the first exe must prove on their PC:** clicks and drags reach the panel without taking focus; it stays put over start and stop; switching windows pauses and catches up; Ctrl + wheel works.

## The home server (this machine, RTX 3090)
- Running in Docker: `http://192.168.1.169:20300`, Parakeet v2 fp16, key in `../mvp-echo-toolbar-docker/keys/api-keys.json` (never commit or print it). Plan and results: `../mvp-echo-toolbar-docker/BUILD-PLAN.md`.
- Best on 45 real-speech clips: v2 fp16, 2.06 % word errors, no lost blocks.
- **Ask first:** delete the four losing models from the `mvp-echo-models` volume (BUILD-PLAN part 2e), and make fp16 the default in `.env.example`. Not deleted yet: the owner was still trying models.
- Not tested: a reboot of this machine. `mvp-asr-lab` and `rda-ui` containers were stopped by the owner.
- Colab: postponed. Its terms forbid remote proxies; at most a watched demo.

## Open
- First recording after the standby time (30 s) can still wait up to 2 s in a quiet room. The log now has `capture-ready ... firstSound=`; tune from the owner's logs, never blind (past bug: lost first words). Until then: Microphone standby 5-10 min.
- A shorter standby time only applies after the current wait or the next recording.
- `CLAUDE.md` and `.claude/docs/` still say "no cloud, Whisper"; the owner decides the wording.
- Context7 rejects its API key; it needs renewing.
- One test fails on this machine only: the bundled 110M model file is not here (CI has it).

## Unproven (needs the owner's PC)
- 3.2.16: second recording starts at once; Bluetooth headset; wake from sleep; accuracy in a noisy room.
- Older: Nemotron GPU speed, pop-up notices on the portable exe, batched Redux on a real GPU.

## Rules that bite
- No guessing: official docs plus real production examples first. Short, plain answers; mock up UI before building it.
- **Iterate locally, GitHub at the end** (owner, 22 Dec): bigger changes get quick local runs; the GitHub build comes last and is the only exe that is released. First job for the preview window: see if this Linux box can make a Windows test exe (no Wine; needs `mvp-echo-build-deps.zip` from release `build-deps-v0.0.0` plus `scripts/fetch-engines.mjs`; untried). The UI already runs here with `node_modules/electron/dist/electron --no-sandbox --ozone-platform=headless --disable-gpu`.
- Commit/push only on the owner's word. GitHub builds need the `mvp-scale` gh account.
- Search rules and MM3 guidance: `../CLAUDE.md` and `../AGENTS.md`. Do not run `git stash`.
