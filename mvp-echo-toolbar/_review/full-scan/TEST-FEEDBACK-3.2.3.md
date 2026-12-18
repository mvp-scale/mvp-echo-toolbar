# Test feedback on 3.2.3 (captured 2026-12-18; no fixes started)

Status: CAPTURED ONLY. Nothing below has been changed or built. Waiting for the maintainer's "go" before any work.

## Feedback, verbatim (maintainer, while testing the 3.2.3 exe)
> testing is going well.. just need one validation.. ctrl+alt+z and the the other live command does past into the clip board and allow for the me to talk into any forma for text field in the system.

## Restated
- The maintainer's test of 3.2.3 is going well overall (which rows were tried is not stated yet).
- One validation is needed: both hotkeys should put the dictated text into the focused text field of any app, via the clipboard.
  - Ctrl+Alt+Z (dictate)
  - Ctrl+Alt+Shift+Z (live)
- Expected behaviour (his words, as I read them): speak, and the text lands in whatever text field has focus, anywhere in Windows.

## What the code does today (read from source, not run; V)
- Hotkeys: `DEFAULT_SHORTCUT = 'CommandOrControl+Alt+Z'` and `DEFAULT_LIVE_SHORTCUT = 'CommandOrControl+Alt+Shift+Z'` (`app/main/main-simple.js:~118-120`).
- Clipboard: `copy-to-clipboard` writes the text, reads it back, retries once, returns real success (`app/main/main-simple.js:~1370`). Live mode reuses that channel on stop (`app/main/live-ipc.js:33`).
- No paste or typing step exists: no `SendInput`, no simulated Ctrl+V, in `app/main` (grep, V). So the text reaches the clipboard and the user presses Ctrl+V.
- Typing into the focused field is a roadmap item: memory "Roadmap after switching" and `research/typing-injection.md` (koffi + `SendInput` Unicode; limits: elevated windows, password fields, antivirus heuristics on an unsigned exe).

## Open questions for the maintainer (not blocking the capture)
1. Is the observed behaviour "text is on the clipboard but I must press Ctrl+V", or did the text not reach the clipboard at all in some apps? (This decides whether it is a missing feature or a bug.)
2. Which apps or fields did he test in, and was any of them an admin window?
3. Dictate (Ctrl+Alt+Z): paste automatically after the clipboard write? Live (Ctrl+Alt+Shift+Z): type each committed utterance as it lands?
4. Other findings from the test so far: not yet captured. Add them here before any fix starts.

## Decisions / next
- No work until "go". When he says go: restate scope, then build with a test first, per the project rules.

## Update 2026-12-18: model results from the maintainer's test of the 3.2.3 exe (captured only; no registry change yet)

Verbatim: "yes the models that have the "-" should be dropped.. all the others appear to work.."

Numbering is from the table in the chat (C = CPU, G = GPU).

| Result | Rows |
|---|---|
| Works (maintainer: "appear to work") | C1 Parakeet 110M, C2 Whistle CPU, C3 Parakeet v2 CPU, C4 Redux CPU, C5 Fluid Pro CPU, C6 Fluid Mini CPU, C7 Cohere CPU; G1 Parakeet v2 GPU, G2 Whistle GPU, G3 Redux GPU, G4 Fluid Mini GPU, G5 Cohere GPU, G6 Phonon GPU |
| Drop ("-") | Phonon CPU, Fluid Pro GPU, the old retired Whistle GPU row |

Evidence caveats (not numbers, no machine named): the result is the maintainer's observation, with no WER, RTF or load time recorded; which machine(s) and GPU(s) each row ran on is not stated; "appear to" is not a pass of the silence or determinism rungs.

Implications, pending his "go" (not done): the five GPU rows now `unproven` (G2 to G6) have a real-run observation and could move to `ready` with an evidence record of kind `maintainer-test` (machine to be filled in); Phonon GPU (G6) now has evidence too, which contradicts the earlier plan to leave it without evidence; the three dropped rows stay `unavailable`/`retired` in the registry (rows are never deleted) and stay hidden in the picker.
Open: which machines and GPUs; whether the ladder (`--gpu-lab`) should still run for numbers.

## Update 2026-12-18: quality scores, 1-3 stars (kept by the maintainer; recorded only)
Source: the lab's scoring of the card, challenged and adjusted in chat. Scale: 3 stars = WER about 2.5% or less and clean on silence; 2 = 2.5-6%; 1 = above 6% or hallucinates. Caveats: scores mix datasets (Cohere is published FLEURS, Parakeet is clean read speech); Redux CPU and Fluid Pro CPU are scored for the shipped int8 files, not the lab's GGUF/FP32; v2 k2 archive and the fp16 GPU paths are unmeasured; Phonon GPU is 3 only if the measured file is the shipped one.

| Row | CPU | GPU |
|---|---|---|
| Parakeet 110M | ** | n/a |
| Whistle | * | * |
| Parakeet v2 | *** | *** |
| Redux | ** | ** |
| Fluid Pro | ** | dropped |
| Fluid Mini | *** | *** |
| Cohere Nano | ** | ** |
| Phonon | dropped | *** |

Follow-up to send the lab (optional): run all 13 shipped files on the same 96 clips; score Cohere and Phonon from that shared set.

## Update 2026-12-18: listening indicator choice (captured; mock-ups only, not in the app)
Maintainer: styles 5 (level bars) and 3 (spinner) work best; make a tiny version; no word, just the working icon. Constraint: ASCII only, raw, works in Windows cmd, Linux terminal, SSH, and across any web form or Windows app. Mock-ups: `mockups/listening-ascii.js`, `mockups/listening-tiny.js`, `mockups/listening-indicators.html|gif`. Decision recorded: tiny listening = 4-char level bars from the mic level; working = 1-char spinner. Open: where it renders in a target app (separate pill vs in-field).

## Update 2026-12-18: indicator winner (decided by the maintainer; not built)
Winner: "braille 4 (Unicode, D)": 4-character braille oscilloscope, frames = a 4-wide sliding window over the pattern U+2840 U+2844 U+2846 U+2847 U+28C7 U+28E7 U+28F7 U+28FF and back (see `mockups/listening-indicators.html`). Drawn inline at the cursor, erased with 4 backspaces per frame, abort on any real keypress.
My defaults, not yet confirmed: ASCII fallback for terminals that cannot draw braille (legacy cmd.exe raster font) = the 4-char dot level meter (` .:!|`); frame interval 200 ms, not 80 ms (80 ms = 12.5 frames/s x 8 keystrokes = about 100 keystrokes/s into the target app, a flood risk; probe on a real PC); brackets off unless the maintainer asks.

## Update 2026-12-18: first real Windows evidence for live typing (3.2.4/3.2.5), maintainer's paste
Probe (sendinput-probe.ps1, legacy console, ConsoleWindowClass): SendInput accepted all events in unicode 54/54, vk 66/66, paste 24/24, error 0, INPUT size 40; `keys down` after unicode typing = [] (our own packets do not linger). Maintainer: "seems to work pretty reasonably"; Notepad is the only place where text bled over.
Live run into Notepad (maintainer's paste, top = Notepad, bottom = toolbar output):
- Notepad: `This ⡄⡄⡄⡄⡄⡄⡄⡄⡄⡄⡄⡄⡄⡄ Of my voice ⡄⡄⡄⡄⡄`
- Toolbar (correct text): `This is an example. Of my voice being pasted into Notepad. ... this is is live voice`
Reading (A): the marker was drawn repeatedly and NOT erased (about 14 marker glyphs left between words), and typed words went missing (`is an example.` and `being pasted into Notepad.` absent). That is the Backspace-burst garbling that three public reports describe for Win11 Notepad (research/live-typing-failure-patterns.md row 3). Decision: no erase-and-redraw animation in Notepad (RichEdit) or Windows Terminal; ASCII-only marker as the default; braille becomes an optional theme; clipboard paste fallback per window class.

## Update 2026-12-18: picker design feedback (maintainer; mock-up `mockups/picker-v3.html`, not in the app)
Keep: light theme matching the real app (white, #252525, #1a43ff, Segoe UI); Recorded | Live switch; eye icon far right to hide; Hidden (n) list with Show and Remove download; selected row cannot be hidden; stars computed from measured WER. Changes asked: drop the WER percentage line from rows (single-line rows), "Top pick" inline on the same line, and live mode must not grey out GPU rows unfairly (fixed in the mock: red "not for live" only when measured; grey "est. slow" / "not measured" otherwise). Maintainer: "perfect ... it fits". Stop generating executables until told; lab feedback arriving to make the picker data accurate.
