# GO — MVP-Echo Toolbar

_Saved 2026-12-18 · branch `dev` at `ed3701c` · ~180 uncommitted paths (nothing committed; he must say "commit") · paths relative to this folder_

## Mission
A local, private voice-to-text toolbar for Windows that is the best in the industry for speed, reliability and ease of use on CPU and GPU. Why: dictate into any window (cmd, browser forms, Windows apps) with models that run on his PC.

## Goal now
Wait for the ASR lab's results (scores for every CPU/GPU model in two scenarios: recorded and live), then build: (1) the compact picker, (2) separate Recorded and Live model choices, (3) the lab's recorded-stitching and live emitter methods, (4) clear start/stop sounds.

## Next step
Do NOT build an exe until he says. Wait for his paste of the lab results. Then update the picker mock-up data (`_review/full-scan/mockups/picker-v3.html`: light theme, only Accuracy + Speed/Live stars, no tags) and show him; "build it" = wire it in. — `_remove/scorey.md` (score matrix so far), `_remove/image*.png` (current picker)

## What is built (working tree; last exe = 3.2.7, built BEFORE the sound work, so the next build is 3.2.8)
- Models on his PC all work: CPU = 110M, v2, Fluid Mini, Redux, Fluid Pro, Cohere, Whistle; GPU = v2, Redux, Fluid Mini, Cohere, Whistle, Phonon. Dropped: Phonon CPU, Fluid Pro GPU, old Whistle GPU row.
- Live typing (Ctrl+Alt+X; Ctrl+Alt+Z = recorded): types committed words; paste in Notepad/Windows Terminal; no inline marker; one press always stops; follows focus, holds text while our own window has focus. Still the OLD chunked live engine (3 s GPU / 8 s CPU chunks).
- Sounds (code done, unbuilt, untested on Windows): one persistent AudioContext, 0.12 s lead-in, two sounds in both modes: rising chirp = start, ding = stop (live: ding at the stop press, none at delivery; recorded: ding at delivery). Logs `cue ...` lines.

## After that (his design)
1. Picker: stars computed from measured data, Recorded|Live switch, eye to hide, "N hidden" with eye (show) / trash (remove download), Top pick inline, selected row cannot be hidden.
2. Recorded vs Live = two independent model choices (Ctrl+Alt+Z uses Recorded model, Ctrl+Alt+X uses Live model); status bar shows both. (My reading; he has not corrected it.)
3. Recorded mode: batch the recording and stitch with about 1 s context each side — he is sending the lab's technique (earlier lab data said 5-20-5 for v2; use his new guidance).
4. Live mode: NO batching; balance sentence accuracy and speed; port the lab emitter (LocalAgreement; `sentence` mode for terminals) + Silero VAD (2.2 MB, MIT) — `_review/full-scan/research/asr_results/file_share/q7_files.zip`, `a5.md`, `a6.md`; he will send more guidance.
5. His real-PC results for typing/stop/sounds: logs at `%TEMP%\mvp-echo-toolbar-debug.log`; test list `_review/full-scan/probes/LIVE-TYPING-FIRST-REAL-TEST.md`

## Open decisions
- None blocking. Phonon CPU revival (lab: 2.0% WER) parked.

## Rules that bite
- No guessing: Context7 + primary sources + his real-PC log first; tag V/R/A. No exe unless he says.
- Match the app's look (white, #252525, #1a43ff, Segoe UI); HTML/text only, no PNG/GIF/extra files; no extra tags or text in the picker.
- Commit/push only on his word; `gh auth switch -u mvp-scale` first; exe straight into `dist/`; bump 3.2.x in BOTH package.json on a build.
- `grep` is an index override: `/usr/bin/grep -rn`. Do not run `git stash`. Stars: 3 = WER <=2.5% clean on silence; 2 = 2.5-6%; 1 = >6% or hallucinates.
- Bottom line in 2-4 lines, one traffic-light ask at the top; the lab is relayed by him (limited rounds).

## Parked
- Linux X11/macOS behind a platform interface; AMD untested; real-GPU `--gpu-lab` ladder on his RTX/XPS
