# Sceptic: where a small or hidden live panel fails someone who dictates all day (23 Dec 2026)

Tags: **[C]** cited, **[R]** read in our code, **[M]** computed from our colours, **[O]** my opinion. Nothing was run on Windows. No MM3 run.
Screen numbers assume 1920 x 1080 at 100%. "Tie-in" and "Look" = `../research/taskbar-tie-in.md` and `win11-look.md`.

## Ballot
1. **Taskbar: (a) flush on the top edge, touching the line. 0.75.** A 12 px gap hides more of the app, not less. Not (b). (c) only as a look (a
   thin tab sitting on the line), never as an unlabelled strip. Default place: right edge 384 px in from the screen edge, clear of the
   360 px flyouts (0.55). With an auto-hiding taskbar keep today's gap plus the taskbar's height.
2. **Smallest form: 28 px high, 200 px wide (floor 180). 0.75.** Contents: state shape, the word "Live" or "Paused", app icon and short name, a
   28 x 28 Stop at the outer end, a 3 px level line. No dictated words. It grows on a click, or on a 500 ms rest of the pointer; by itself only
   when Paused has had words waiting for 1.5 s, or for an end or error message.
3. **Header or footer: (b) thin enough to park by hand. 0.9.** No following.
4. **Side: (a) floating column. 0.65.** 280 wide (240 to 420), 240 px to 60% of the work area high. Starts at least 96 px below the top; stops
   16 px short of a right edge, flush on a left edge. (b) AppBar later, as an opt-in.
5. **Top right: small form only, its right edge 150 px in from the screen edge, touching the top. 0.75.** Three buttons are 138 x 32 (Look
   [C]), plus 12. Anything taller than 32 px starts 96 px down. A drop inside the keep-out zone slides left.
6. **Resize: left and right ends always; top and bottom only when 80 px or taller. 0.7.** 180 x 28 up to 900 x 60% of the work area. Layout
   follows size by itself; the chevron jumps between the last small and last large size. "Small" is one click, not an exact drag.
7. **Drop following another app's window (3a). 0.9.** Runner-up: anything drawn over the taskbar (1b).

## How small before it fails
- **Colour alone cannot carry the state.** [M] Our Live blue and Paused amber are almost equally bright: 1.08 to 1 in light mode, 1.36 to 1 in
  dark. The hue does survive simulated red-green colour blindness (blue against olive), so colour helps, but a 3 px strip in the corner of the eye
  gives almost no light/dark change when typing pauses. WCAG says colour must not be the only visual means of conveying information
  [C https://www.w3.org/WAI/WCAG22/Understanding/use-of-color.html].
- **The strip can also vanish into what is behind it.** [M] Dark mode over a white page: Paused yellow on white is 1.32 to 1, Live blue 1.8
  to 1. The panel follows the taskbar theme [R `live-panel-window.js`, `view()`], not the app it is parked on. It needs a 1 px dark-and-light outline.
- **Minimum signal, all of it, at every size** [O]: Live = blue + round mic badge + "Live" + moving line. Paused = amber + square badge with two
  bars + "Paused" + a dashed line. Movement cannot stand alone: a silent user has none, and today the line also moves while Paused
  [R `PanelApp.tsx`, `metered`].
- **Target name: today's 560 px panel already loses it.** With "Type in Chrome" showing, the target is dropped below 72 px
  [R `PanelApp.tsx`, `fit()`; visible in `sheet.png`, row 3]. That breaks the brief's own rule. Write "Paused for Notepad" and let the count shrink.
- **Pausing protects windows, not places inside a window.** Only the window handle is compared [R `live-typer.js`, `targetWindow()`]. Another browser
  tab, form field, terminal tab or pane is still "Live > Chrome". The words themselves are the only clue, and the small form does not show
  them. In `vim`, `less` or Gmail with no field selected, words act as commands [O]. So the small form must be a choice, never the default.
- **Forgetting is bounded, but coming back is not gentle.** Live stops itself at 590 s, with a warning at 540 [R `live-config.ts`]. Up to 20,000
  characters are held while Paused and typed as soon as the target is in front [R `live-typer.js`]. Take a call with a tiny amber
  tab showing, return to the terminal, and the call is typed into it.
- **The tray is not a second light.** Live uses the ordinary recording icon and changes only the tooltip [R `tray-manager.js`, `setLiveTyping`], and
  new icons start in the overflow [C, Tie-in section 3].

## What it covers
| Parked at | It covers | Safe rule [O] |
|---|---|---|
| Top, centre | Browser tabs. Teams users: the bar "always makes it impossible to click some of the central tabs" [C https://techcommunity.microsoft.com/discussions/microsoftteams/allows-users-to-move-or-hide-the-teams-share-content-toolbar/4037575] | Never a default; 28 px high, 200 wide |
| Top right | Minimise, maximise, close; with many tabs, the last tabs | Keep-out zone, vote 5 |
| Just under a header | Address bar, ribbon, search, extension buttons | By hand only |
| Bottom, flush | Status bar, horizontal scroll bar, last terminal line, compose box | 28 px, right of centre; prompts and compose text start at the left |
| Bottom right corner | Notifications and Quick Settings: 360 px wide [C, Look]. We sit at `screen-saver` level [R], so probably on top of their buttons (untested) | Default 384 px in; the user may still drag it to the corner |
| Right side | Scroll bar (12 px [C, Look]) and, if full height, the close button | 16 px in, 96 px down |
| Left side | Folder trees, chat lists, mail folders | Fine; the user picks it |
| On the taskbar | App buttons, overflow, hidden-taskbar reveal (bug reports in Tie-in section 1) | Do not |

Even dragging is no cure: with Teams' bar, moving it means "covering content and getting in the way"
[C https://dev.to/vitalets/fix-the-most-annoying-ms-teams-bug-reveal-hidden-tabs-while-presenting-47ik]. Size matters more than place.

**Our own snapping blocks header parking today** [R `panel-bounds.js`]: a drop within 40 px of an edge is pulled to 12 px from it, so the panel
straddles the title bar and the toolbar. Set the margin to 0 and the pull to about 12 px for small sizes.

## What other products teach
- **Hover growth at a screen edge is a known irritant.** Teams' thin bar: "if you barely scroll over/touch it, it immediately opens up the big share
  screen bar" [C https://learn.microsoft.com/en-us/answers/questions/4434020/resolved-when-sharing-your-screen-in-the-new-teams]; it triggers "when you
  move your mouse close, which you do when navigating browser tabs"
  [C https://learn.microsoft.com/en-us/answers/questions/4435678/screen-sharing-toolbar-relocation]. A strip on the taskbar line is worse: the pointer crosses it on every trip to the taskbar [O].
- **Always-on and unshrinkable is hated too.** Voice access stays while it is active: "having it in your face all the time - is unacceptable"
  [C https://learn.microsoft.com/en-us/answers/questions/3907591/how-do-i-hide-the-voice-typing-launcher-bar-on-top]. So the owner is right to want it small.
- **Wispr Flow hides only the resting bar.** Its hide option is not offered during dictation, and its docs do not say what shows while recording with the
  bar hidden [C https://docs.wisprflow.ai/articles/1790396454-move-and-dock-the-flow-bar-on-desktop]. We have no resting bar, so "hide" has less to do here.
- **Small windows get lost.** Live captions "went to a place outside the desktop"; the fix, marked helpful by 40+ people, was Task Manager, Maximize
  [C https://learn.microsoft.com/en-us/answers/questions/3971711/windows11-live-captions-not-working]. We always clamp into the work area [R `place()`]; keep that for free sizes.
- **macOS lets users hide its microphone dot only on external displays**, not the main one [C https://support.apple.com/en-ca/118449].
- **Not found:** first-hand reports of dictation or a recorder left on by mistake. That risk is reasoning, not evidence. Zoom and Apple forum pages would not open, so I do not use them.

## Hide, and getting it back
- **Small is allowed while live. Gone is not** [O]. Stop is how you make it go away. No X, no "hide for an hour", no fade to transparent.
- **There is already a hidden mode, and it is the riskiest one.** Turning the panel off mid-session also ends target pinning, so waiting words go to
  whichever window is in front next [R `pinWindow: livePanel.usable()`, `settingChanged()`]. The same follows a second page crash (`failed = true`).
  Smallest fix: the setting applies from the next start; on a crash, hold the words and stop.
- **Finding it** [O]: every start shows the normal bar for 2 s, then shrinks to the saved size where it sits. While live, a left click on the tray icon
  brings it home at full size and flashes it once. "Reset position" exists only in Settings today [R]; add it to the tray menu.
  The live hotkey stops a session with or without the panel, unless another app holds the key [R `main-simple.js`]; put that key in Stop's tooltip and the tray menu.

## Risk table
| Idea | How it fails | Smallest safe version |
|---|---|---|
| 3 to 6 px strip on the taskbar line | No word, no name; reads as an app's running mark; grows on every taskbar trip | 28 px tab touching the line, with word and name |
| Grow on hover | Opens under a passing pointer; Stop lands under a click | 500 ms rest; never while a button is down; shrink 800 ms after leaving |
| Stop on a tiny target | Hit by accident, then sentences are spoken to nothing | 28 x 28 (WCAG floor is 24 [C https://www.w3.org/WAI/WCAG22/Understanding/target-size-minimum.html]); same screen spot in both sizes, so the bar grows away from it; dead for 300 ms after growing; "Live typing is off" always shown large |
| Chevron outside Stop (today) | When small becomes large, the control under the pointer changes | Stop outermost, chevron inside it |
| Resize edges on a 28 px bar | The edges eat the drag area; a drag turns into a resize | Ends only, 6 px each |
| Grow by itself on Paused | Every Alt+Tab makes it jump | Colour, shape and word at once; growth after 1.5 s with words waiting, and not while the pointer is within 16 px |
| Waiting words typed on return | Minutes of talk land in a terminal | Over 60 s away and over 40 words: ask, "Type 240 words here" or Copy |
| Following a window | Hides or moves with the target exactly when Paused must be seen; lags; breaks on minimise and custom title bars | Park by hand; one saved place and size |
| Side column | Covers scroll bar and close button; long text invites reading, not watching | Vote 4 rules; state row pinned at the top, "Type in" on its own line |
| AppBar | All maximised windows reflow at each start and stop; a crash may leave the gap (Tie-in, unconfirmed) | Later, opt-in |
| Free sizing | A size that hides Stop or the name | Fixed floor; drop in order: words, count, chevron. Never word, name, Stop |

## Five situations the mockup must show
1. **Maximised dark Windows Terminal, long output, prompt on the last line,** panel small and flush on the taskbar: Live, then Paused
   because Chrome is in front with 12 words waiting. Can you read both states from the far side of the screen? Show it in grey too.
2. **Maximised browser with 15 tabs and a form,** panel small at the top right: tabs, minimise and close all still clickable; then the wrong form field
   is selected while the panel still says "Live > Chrome".
3. **Teams or Outlook compose at the bottom, a notification arriving, then Quick Settings open,** panel flush at the clock corner beside the 384 px version.
4. **The pointer travelling to a taskbar button through the panel,** played at real speed: no growth, no Stop. Then a deliberate rest and click on Stop.
5. **Lost and found:** white document, dark taskbar theme, small panel parked in Word's header, Paused for a minute. How does the owner notice it, find
   it, and get it back with one action? Include the end: "9 words copied" starting from the small form.
