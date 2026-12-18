# Live typing (3.2.4): first real Windows test

## Step 0 (do this FIRST, before any row below): run the SendInput probe

File: `_review/full-scan/probes/sendinput-probe.ps1` (copy it to the Windows PC). It sends the same kind of keystrokes the app sends, with no MVP-Echo involved, and tells us whether Windows and each target window accept them.

From a **normal (not administrator) PowerShell** window, in the folder holding the script:

```
powershell -ExecutionPolicy Bypass -File .\sendinput-probe.ps1
```

You have 5 seconds after starting it to click the target window; do not press Enter in cmd. Then run the same thing with each of these variants, one at a time:

```
powershell -ExecutionPolicy Bypass -File .\sendinput-probe.ps1 -Mode vk
powershell -ExecutionPolicy Bypass -File .\sendinput-probe.ps1 -Mode paste
powershell -ExecutionPolicy Bypass -File .\sendinput-probe.ps1 -DelayMs 5
powershell -ExecutionPolicy Bypass -File .\sendinput-probe.ps1 -Batch
```

Run the whole set once in EACH of these four targets:

1. Legacy console: press Win+R, type `conhost.exe cmd`, Enter, then click that window.
2. Windows Terminal (any tab).
3. Classic Notepad (the old Edit-control Notepad, if you still have it).
4. Windows 11 Notepad (the new tabbed one).

For every run copy the probe's console output (the `INPUT size`, `foreground`, `keys down`, `SendInput accepted n/m, last Win32 error` lines) and say what actually appeared in the window. Then do the app rows below.

After the app rows, also copy every line containing `Live typing` or `inject:` from `%TEMP%\mvp-echo-toolbar-debug.log` (these now include the foreground class and process at each start, the keys that caused an abort, every state change with its reason, and each successful send as counts only, never your text).

Why this exists: everything below was built and tested on Linux with a fake injector and a fake koffi. Nothing has typed into a real Windows app yet. Each row is a real-PC proof.

Known deliberate behaviour: by default there is NO marker at all (the animated marker garbled Notepad in your 3.2.4 run). Nothing is typed except your words.

3.2.7 behaviour (from your 3.2.6 log; built and tested on Linux with fakes only, nothing here is proven on Windows until you report it):
- **One press always stops.** Ctrl+Alt+X ends live whatever state it is in: typing, held, starting, or a typer that already gave up. It ends the microphone session too (mic released, final words delivered to the clipboard as before). There is no "resume" press any more. If the clean stop has not finished in 400 ms the app force-resets and logs `stop watchdog fired`.
- **A click or a key press does not pause or stop typing** (with the marker off nothing is Backspaced, so there is nothing to protect). A focus change does not pause it either. The old pause-on-input is still there behind the config key `liveAbortOnInput` (default false); you do not need it.
- **Follow the focus.** Words go to whichever window has the foreground when each chunk arrives. While the foreground is the MVP-Echo window itself (or an administrator window, or unreadable) the words are HELD (up to 2 000 characters, oldest dropped first) and typed in order as soon as another window has focus. The log says `holding N chars (foreground is own-window)` and `hold released, delivered N chars`, lengths only. Stopping discards anything still held.
- **If typing cannot start or dies** (modifiers not released in 3 s, administrator window at the moment you press, an injector error) the live session ends too and you get a notice; it never keeps listening with nothing typing. Log: `typing cannot continue (<code>); ending the live session`.
- **You can hear and see that live is on.** Start: the existing rising two-note chirp when the mic is confirmed live. Stop: the same single ding as recorded mode, once, the moment the stop takes effect (no separate stop tone; delivery plays no second ding; a stop that then delivers nothing may still add the existing nothing-heard or warning notice). While live typing is typing, the tray tooltip reads `MVP-Echo: live typing ON` (the tray icon is the existing recording icon the app already shows for live; no new icon, no overlay).

Setup: run the next build (not elevated). Pick a model that works live (a CPU row you already trust). Open Settings and confirm the live hotkey reads Ctrl+Alt+X, Marker reads "Off (type only your words)" and Insert reads "Auto". Report back one line per row: PASS, or FAIL plus what you saw. Also copy the `Live typing: start ... markerPolicy=... injectMode=...` log line for each row: it names the window class, the focus-control class and the mode chosen.

Keys: Ctrl+Alt+Z = normal record (unchanged). Ctrl+Alt+X = live typing. Press it to start; press it again, at any moment and whatever happened in between, to stop (one press).

What changed since the 3.2.4 run (built and tested on Linux with fakes only; nothing below is proven on Windows until you report it): no marker is typed anywhere by default (so no erase, no redraw, no Backspaces); Windows Terminal and Win11 Notepad (RichEditD2DPT) get committed words by clipboard paste (Ctrl+V) and your clipboard text is put back 4 seconds after the last words if nothing else changed it; every other window gets typed keystrokes; a send that comes back short is retried once slowly, then the session switches to paste and tells you once.

| # | Where | Do this | You should see | Report |
|---|---|---|---|---|
| 1 | Win11 Notepad (new tabbed one, not elevated) | Put some text in the clipboard first (copy the word `KEEP` from anywhere). Click in the text area. Press Ctrl+Alt+X, release all keys, say two sentences with a pause between. Press Ctrl+Alt+X again. | No dots, no marker of any kind. Your words appear in order with single spaces and no missing words (the 3.2.4 run lost `is an example.` and `being pasted into Notepad.`). Log says `focusClass=RichEditD2DPT` (or the class it really is), `markerPolicy=none`, `injectMode=paste`. About 4 seconds after the last words, Ctrl+V in another place pastes `KEEP` again. | PASS/FAIL; any missing, doubled or garbled words; the class in the log; was `KEEP` back on the clipboard |
| 2 | Notepad, held keys | Press Ctrl+Alt+X and keep Ctrl+Alt held for 2 seconds while speaking. | Nothing is typed while they are held (no shortcuts fire, no menus open). Typing starts after you let go. | Did any menu or shortcut fire; how long until the first words |
| 3 | Notepad, key during live | Start live, then press the letter Q mid-sentence. | Live typing does NOT pause; your Q lands in the text and the words keep coming. No notice. | Did typing continue; any words lost around the Q |
| 4 | Notepad, click during live | Start live, click elsewhere in the text. | Not paused. New words appear where you clicked. None of your text is deleted. | Any of your text deleted (must be none); did words follow the new caret |
| 5 | Chrome textarea (a simple web form), then the Chrome address bar | Same as row 1 (no clipboard check needed). | No dots. Words typed by keystrokes (`injectMode=type`), class `Chrome_WidgetWin_1` / focus `Chrome_RenderWidgetHostHWND` in the log. In the address bar note any autocomplete reaction. | PASS/FAIL; autocomplete weirdness; any missing words |
| 6 | Windows Terminal (PowerShell tab, and a cmd tab) | Click the prompt. Press Ctrl+Alt+X, speak a short sentence, stop. | No dots. Words appear at the prompt by paste (`injectMode=paste`, class `CASCADIA_HOSTING_WINDOW_CLASS`), no Enter pressed. Bracketed paste or a paste-warning dialog may appear in some Terminal settings: say if it does. | Words complete or not; any dialog; class in the log |
| 7 | cmd.exe (classic console window via Win+R `conhost.exe cmd`) | Same. | No dots. Typed by keystrokes (`injectMode=type`, class `ConsoleWindowClass`); your probe already showed this class accepts SendInput. Words complete, nothing else typed. | Words complete or not; leftover characters |
| 8 | Classic Notepad or another edit box (WordPad, a Word document if you have them) | Same as row 1. | Log shows the focus class (for WordPad/Word a RichEdit-family class) and `injectMode=paste` for RichEdit-family classes. | The class in the log; words complete or not |
| 9 | Elevated Notepad (right-click, Run as administrator) | Click in it. Press Ctrl+Alt+X. | One notice that the app cannot type into an administrator window. Nothing typed, and live ends (mic off) instead of listening on. The notice appears once, not on every press. | Notice text; any characters typed |
| 10 | A password field (a website login, or a Windows password box) | Click in it. Press Ctrl+Alt+X, speak. | Unknown: report what happens. This is a safety observation; do not use a real password. | Typed or blocked |
| 11 | Focus change | Start live in Notepad, then Alt+Tab to another window (say Chrome). | Typing follows: new words go to Chrome. Alt+Tab back: they go to Notepad again. Log shows `following focus to class=...`. | Did words go to the window that had focus; any missed or doubled |
| 12 | Long text | In Notepad, then in Chrome, dictate about 500 characters, with accents (e.g. "cafe, naive") if you can. | All committed words arrive in order. | Missing or reordered words; speed |
| 13 | Insert setting | In Settings change Insert to "Always type keystrokes", repeat row 1; then "Always paste", repeat row 5. | The log line shows `injectMode=type` / `injectMode=paste` with `(setting type)` / `(setting paste)`. Row 1 with type is the A/B for the 3.2.4 loss: say whether words go missing again. | Which words go missing, if any, in Notepad with typing |
| 14 | Short-send path (only if it happens) | Nothing to do. | A notice "Live typing switched to paste for this session: the window did not accept N of M characters" means a send came back short and the retry failed. Lengths only. | Did it appear; in which app |
| 15 | Marker, only if you want to look (not part of the pass criteria) | Settings, Marker = "Dot meter". Repeat row 7 and row 5. | A 4-character dot meter that updates at most twice a second and is erased by exactly 4 Backspaces. Windows Terminal and Notepad still show no marker. Do not use this row to judge row 1. | Anything garbled; leftover dots |

Also report: any lag in the target app while live typing runs; whether Ctrl+Alt+Z still records and copies as before; for each clipboard row, whether your own clipboard text was still there after about 5 seconds.

What I cannot tell you from Linux: whether SendInput or Ctrl+V reaches each app, whether koffi loads GetGUIThreadInfo / GetClipboardSequenceNumber inside the packaged exe, antivirus reaction to key injection on an unsigned exe, UIPI behaviour, IME interaction. The short-send check only sees SendInput accepting fewer events than it was given; a window that accepts every event and still drops characters (what 3.2.4 may have done in Notepad) is not detectable from the counts, which is why paste is used by class instead.

## Added for 3.2.7: stop, hold, cues (rows 16-21)

| # | Where | Do this | You should see | Report |
|---|---|---|---|---|
| 16 | One press stops, after a click | Start live in Chrome, say a sentence, click in the page, change focus once, then press Ctrl+Alt+X ONCE. | Live ends on that one press (ding at the press, tooltip back to normal). Log: `Live: stop (hotkey)`, then `Live typing: stopped (hotkey)`, `Live: session ended`. Mic indicator off. (3.2.6 needed four presses over 48 s.) | Number of presses needed; time from press to mic off |
| 17 | Own-window hold | Click the MVP-Echo toolbar/popup so it has focus, press Ctrl+Alt+X, speak, then click into Notepad. | Nothing is typed into the toolbar. When Notepad has focus the held words appear in order. Log: `holding N chars (foreground is own-window)` then `hold released, delivered N chars`. | Words complete and in order; any typed into the toolbar; the log lines |
| 18 | Stop while held | Same as 17 but press Ctrl+Alt+X (stop) while still held, then click Notepad. | Nothing appears in Notepad afterwards (held text discarded). The final text is on the clipboard as for any live session. | Anything typed after the stop |
| 19 | Stop right after starting | Press Ctrl+Alt+X and hold Ctrl+Alt down for 2 s, then (still holding or just after) press it again. | Live ends at once; no 3 s wait; no session left running. | Did anything keep listening |
| 20 | Typing cannot start | Hold Ctrl+Alt+Shift for 4 s after pressing Ctrl+Alt+X, or press it in an administrator window. | A notice, and the live session is OFF (mic indicator off, no hidden listening). | Mic indicator state; notice text |
| 21 | Cues and tooltip | Start live, hover the tray icon, stop. | Rising chirp at start; tooltip `MVP-Echo: live typing ON` while typing; the ding once at the stop press, none when the text is copied (no falling tone); tooltip back to normal. | Which sounds you heard; the tooltip text |

## Sounds (next build): exactly two, the same in both modes (and what to try if you still hear none)

Two sounds: the rising chirp (C5 to G5) when the mic is confirmed live, and the single 880 Hz ding at the end (text on the clipboard). Same for Ctrl+Alt+Z and Ctrl+Alt+X. Both now come from ONE audio context that stays open, is resumed before each cue, and starts the sound 0.12 s after the cue is requested so a waking headset does not clip it. Not yet heard on the maintainer PC (build 3.2.6/3.2.7: chirp silent, ding heard in recorded mode); nothing here proves the new build fixes that. The log now says what happened.

**Log lines to send back** (`%TEMP%\mvp-echo-toolbar-debug.log`):
- `[capture] cue start state=<before>-><after> lead=0.12 baseLatency=..ms outputLatency=..ms sink=default peak=0.07` and `cue done ...`. `peak` near 0 means the audio graph itself rendered nothing (context clock not running); `peak` about 0.07 (start) / 0.08 (done) but nothing heard means the loss is below the app (Windows or the headset). It proves the graph rendered, not that the headset played it.
- `[capture] cue <name> FAILED <error>` if a cue could not be built or the context could not resume.
- `[capture] audio context statechange <state>` on every change (running, suspended, interrupted, closed).
- `[capture] audio-state-changed audible=true/false` around each cue (Chromium's own view; whether it fires for Web Audio output is not verified).

**Cheap tests, in this order, one change at a time** (press Ctrl+Alt+Z once after each and note whether the chirp and the ding are heard):
1. Windows Sound settings (run `mmsys.cpl`) > **Communications** tab > **Do nothing**. By default Windows lowers other sounds while a call-style mic stream is open. Isolates the volume-ducking cause.
2. Set a **wired** output (speakers or wired headphones) as the default output and repeat. If the cues are heard there, the cause is the Jabra output path (waking up or switching profile when the mic opens), not the app.
3. Tell us whether the Jabra is **Bluetooth or USB** (dongle/cable). A Bluetooth headset switches to a narrow-band call profile when the mic opens; a USB one does not.
4. With the headset: play any sound (a video tab) for a few seconds, then press Ctrl+Alt+Z within 2 s. If the chirp is heard only then, the output was asleep (the 0.12 s lead may need to grow; send the `outputLatency` value).

| # | Check | Expected | Report back |
|---|---|---|---|
| 22 | Recorded: chirp then ding | Ctrl+Alt+Z, speak, Ctrl+Alt+Z. Chirp at mic live, ONE ding when copied. | Heard chirp? Heard ding? The `cue start` and `cue done` log lines |
| 23 | Live: same two sounds | Ctrl+Alt+X, speak, Ctrl+Alt+X. Same chirp, ONE ding (never two) the moment you press stop, none later at delivery. No falling tone. | Heard chirp? How many dings? The cue log lines |
