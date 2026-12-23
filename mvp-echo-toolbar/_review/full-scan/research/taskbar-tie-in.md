# Tying a live-dictation panel to the Windows 11 taskbar

Researched 2026-12-22. Electron 43.4, Windows 11. Nothing was run on a Windows PC.

Tags used below:
- **[P]** primary (vendor docs, or the source code of the product in question)
- **[3P]** third party (press, issue reports, other projects)
- **[I]** my inference
- **[U]** could not confirm

Source links to `main`, `master` or `43-x-y` are branches, not pinned to the Chromium or Electron build you ship. The ranking at the end is my own judgment. It is not an MM3 verdict (I ran none, to avoid writing run records into the repo).

---

## 0. Read first: five things that change the design

1. **Holding Ctrl stops the typing.** Windows does not reset held keys for injected input, and held keys can interfere [P] https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-sendinput . The app already guards this: no typing while any modifier is down (`app/main/live-type/live-typer.js:308`). So during a Ctrl+wheel zoom the words queue and arrive on release. At session end it waits only 2 s for modifiers, then does not type the remaining words (`live-typer.js:46, 472-473`). The panel should say "Paused while Ctrl is held".
2. **The current popup can take focus.** It is created without `focusable: false` (`app/main/main-simple.js:818`). `showInactive()` only covers showing it; a click on it activates it, because Chromium returns "activate" unless the window has the no-activate style [P] https://github.com/chromium/chromium/blob/main/ui/views/win/hwnd_message_handler.cc (`OnMouseActivate`). [I from reading both; test by clicking Stop and watching the foreground window.]
3. **Acrylic will probably look solid.** Background acrylic turns into a solid colour when its window is deactivated [P] https://learn.microsoft.com/en-us/windows/apps/design/style/acrylic . A panel that is never focused is always deactivated. Also, Microsoft reserves acrylic for transient, light-dismiss surfaces [P] https://learn.microsoft.com/en-us/windows/apps/design/signature-experiences/materials . Plan a solid theme-matched surface. [I; test.]
4. **Chromium does report Ctrl on wheel for a never-focused window** (section 4). This part works, provided Windows routes the wheel to the hovered window.
5. **The taskbar can now move** to top, left or right [P] https://support.microsoft.com/en-us/servicing/os/windows-11/2026/08/kb5120998-windows-11-24h2-25h2-update and https://support.microsoft.com/en-us/servicing/os/windows-11/2026/09/kb5124006-windows-11-26h1-update . Older Microsoft help pages still say it cannot [P, stale] https://support.microsoft.com/en-us/windows/experience/personalization/customize-the-taskbar-in-windows . Do not assume "bottom".

---

## 1. Products that feel attached without being embedded

### What makes them read as native

| Trait | Evidence |
|---|---|
| Slide up from the taskbar, slide down on dismiss | "All taskbar flyouts slide up when invoked, and slide down when dismissed" [P] https://learn.microsoft.com/en-us/windows/apps/design/signature-experiences/motion |
| Timing | Entrance 167/250/333 ms, `cubic-bezier(0,0,0,1)`; exit 167 ms with fade; point-to-point `(0.55,0.55,0,1)` [P] same page |
| 8 px corners on flyouts and windows | [P] https://learn.microsoft.com/en-us/windows/apps/design/signature-experiences/geometry |
| Near the icon that opened it; click outside closes it | [P, Windows 7 era guide] https://learn.microsoft.com/en-us/windows/win32/uxguide/winenv-notification |
| Gap of 12 px | Not an official figure I could find [U]. EarTrumpet uses 12 px on Windows 11, right-aligned to the work area rather than centred on its icon [P] https://github.com/File-New-Project/EarTrumpet/blob/master/EarTrumpet/UI/Views/FlyoutWindow.xaml.cs |
| Small travel, not a long slide | EarTrumpet moves 25 px in 130 ms, fading from 0.8 over 140 ms, and skips animation when Windows animations are off [P] https://github.com/File-New-Project/EarTrumpet/blob/master/EarTrumpet/UI/Helpers/WindowAnimationLibrary.cs |

### Product by product

- **Volume/brightness indicator:** bottom centre by default; users can move it to top centre or top left [P] https://blogs.windows.com/windows-insider/2025/06/23/announcing-windows-11-insider-preview-build-26200-5661-dev-channel/ (general availability date [U]). A bottom-centre pill will collide with it [I].
- **EarTrumpet:** praised for showing every slider at one click; complaints are a duplicate volume icon and a very tall list with many devices [3P] https://www.xda-developers.com/this-free-app-fixed-everything-that-annoyed-me-about-windows-volume-mixer/ . Old stutter and wrong-end-position animation bug [P, closed] https://github.com/File-New-Project/EarTrumpet/issues/391 .
- **PowerToys Quick Access:** open complaint that it does not feel native: no animation, shadow drawn over the taskbar, a second icon click reopens instead of closing [3P report on MS repo] https://github.com/microsoft/PowerToys/issues/50013 . Three cheap things to get right.
- **FluentFlyout (taskbar widget + media flyout):** widget drawn over taskbar tabs (open) [3P] https://github.com/unchihugo/FluentFlyout/issues/1136 ; disappears after full screen [3P] https://github.com/unchihugo/FluentFlyout/issues/1209 ; auto-hide collisions, including blocking the hidden taskbar from reappearing (fix PR closed unmerged) [3P] https://github.com/unchihugo/FluentFlyout/pull/1155 ; unclickable taskbar after display changes (PR open) [3P] https://github.com/unchihugo/FluentFlyout/pull/1126 ; positioning regression fixed 2026-12-20 [P] https://github.com/unchihugo/FluentFlyout/releases .
- **Windhawk taskbar media player (overlay mode):** overlaps app buttons when many are open [3P] https://github.com/ramensoftware/windhawk-mods/issues/4619 .
- **Copilot voice:** floating control at the bottom of the screen, X to dismiss, closes itself after silence [P, May 2025 Insider build] https://blogs.windows.com/windows-insider/2025/05/14/copilot-on-windows-hey-copilot-begins-rolling-out-to-windows-insiders/ .
- **Live captions:** Top (default), Bottom, or Floating. Docked modes reserve screen space so apps are not covered [P] https://www.microsoft.com/en-us/windows/tips/live-captions .
- **Voice access:** bar fixed at the top, cannot be moved, "so it won't hide anything else" [P] https://support.microsoft.com/en-us/accessibility/windows/voice-access/voice-access-frequently-asked-questions-faqs .
- **Wispr Flow (closest competitor pattern):** a pill fixed at the bottom drew complaints for covering controls such as a mail Send button; it can now be dragged to the sides and remembers that [3P] https://www.digitaltrends.com/computing/wispr-flow-asked-its-haters-what-was-wrong-and-more-than-700-people-answered/ . It snaps left or right with drop zones, follows the cursor's display, and offers "Hide for 1 hour" [P] https://docs.wisprflow.ai/articles/1790396454-move-and-dock-the-flow-bar-on-desktop .
- **Teams:** "Pin window on top" for meeting windows [P] https://support.microsoft.com/en-us/teams/platform/pin-a-window-on-top-in-microsoft-teams ; users complain the compact window moves by itself [3P] https://learn.microsoft.com/en-us/answers/questions/4422926/how-to-stop-minimized-teams-meeting-moving-on-its .
- **Spotify Miniplayer:** complaints that position and size reset on restart, and one user would rather tuck it into the taskbar [3P] https://community.spotify.com/t5/Community-Blog/Introducing-the-Spotify-Miniplayer-to-Spotify-Desktop/bc-p/5978462/highlight/true .
- **ModernFlyouts, OneDrive, Phone Link, Files:** nothing reliable found on their positioning or reception [U].

Common thread [I]: remember where the user put it, never cover what they are clicking, close or toggle predictably.

---

## 2. Which pattern suits "visible for minutes while working elsewhere"

| | A. Pill on the taskbar's top edge | B. Strip over empty taskbar space | C. Tray flyout, pinnable / torn off |
|---|---|---|---|
| Evidence for | Copilot voice, Wispr Flow use bottom floating controls | FluentFlyout, Windhawk overlay | Native flyout habits; EarTrumpet has a separate full mixer window |
| Evidence against | Wispr complaints about covering controls | Many open overlap/vanish/blocking bugs (section 1) | Flyouts are light-dismiss by definition [P] https://learn.microsoft.com/en-us/windows/apps/develop/ui/controls/dialogs-and-flyouts/flyouts ; no native Windows flyout pin that I found [U] |
| Covers taskbar buttons | No, if inside the work area | **Yes, likely.** Windows reserves nothing for you; finding free space needs native inspection [I] | No |
| Covers app content | **Yes.** Bottom centre is often where chat compose boxes are [I] | No | Yes, bottom right |
| Full-screen apps | Stays on top at `screen-saver` level; must detect and adapt | Floats over a hidden taskbar; same | Same |
| Auto-hide taskbar | Work area equals full screen, so the pill sits where the taskbar slides out [P comment in EarTrumpet source] | Worst case: can block the reveal (FluentFlyout PR 1155) | Offset by taskbar thickness, as EarTrumpet does |
| Left-aligned taskbar | No effect | Free space moves from left of the icons to the middle/right [I] | No effect |
| Tablet taskbar | Collapsed and expanded states differ; swipe up from the bottom edge [P] https://support.microsoft.com/en-us/windows/experience/personalization/customize-the-taskbar-in-windows | Worse | Small effect |
| Several monitors | Choose a display (that of the target window is sensible [I]); remember per display | Taskbar can be on all displays [P] same page | Microsoft says the system tray shows on each screen (same page); which tray `getBounds` reports is [U] |
| Taskbar top / sides | Re-anchor to that edge; a vertical taskbar needs its own layout [I] | Vertical taskbar has almost no usable strip [I] | Anchor like EarTrumpet, per edge |

Full-screen detection: `SHQueryUserNotificationState` needs a native call and polling; games may report `QUNS_BUSY` rather than the D3D value [P] https://learn.microsoft.com/en-us/windows/win32/api/shellapi/nf-shellapi-shqueryusernotificationstate [3P] https://learn.microsoft.com/en-us/answers/questions/1086527/shqueryusernotificationstate-returns-quns-busy-ins . The app already calls Win32 through koffi (`app/main/inject/platform-win32.js`), so no new native module is needed [I].

---

## 3. What Electron gives you

**Taskbar edge and thickness.** `Display.bounds` and `Display.workArea` are in DIP [P] https://github.com/electron/electron/blob/43-x-y/docs/api/structures/display.md . Edge: `workArea.y > bounds.y` means top; `workArea.x > bounds.x` means left; narrower with the same x means right; otherwise bottom. Thickness is the difference [I]. Other reserved bars (docked Live captions, Voice access) also shrink the work area, so the difference is not always the taskbar [I].

**Auto-hide.** No Electron API found [U]. `workArea == bounds` is a hint. The reliable check is `SHAppBarMessage(ABM_GETSTATE)` with `ABS_AUTOHIDE` [P] https://learn.microsoft.com/en-gb/windows/win32/shell/abm-getstate (a query only, not docking).

**Display changes.** `screen` emits `display-added`, `display-removed`, `display-metrics-changed` (`bounds`, `workArea`, `scaleFactor`, `rotation`) [P] https://github.com/electron/electron/blob/43-x-y/docs/api/screen.md . Whether moving the taskbar or toggling auto-hide fires it: [U], test.

**`tray.getBounds()` is not dependable.**
- Electron zero-initialises the rectangle and ignores the result code of `Shell_NotifyIconGetRect` [P] https://github.com/electron/electron/blob/43-x-y/shell/browser/ui/win/notify_icon.cc . A failure can come back as `{0,0,0,0}`.
- New icons go to the overflow by default and only the user can promote them [P] https://learn.microsoft.com/en-us/windows/win32/shell/notification-area .
- For an overflowed icon, reports conflict: the chevron's rectangle, or "false" with no rectangle [3P] https://github.com/egoist/mygo/issues/2126 . Microsoft does not say [P] https://learn.microsoft.com/en-us/windows/win32/api/shellapi/nf-shellapi-shell_notifyicongetrect .
- In the app: `positionPopup()` (`main-simple.js:875`) accepts a zero rectangle as valid, which by its arithmetic puts the popup at the top left [I]. Treat zero width as "unknown" and fall back to the work-area corner.
- A GUID keeps the icon's position across updates, but is recommended only for signed apps; unsigned, it is tied to the exe path [P] https://github.com/electron/electron/blob/43-x-y/docs/api/tray.md . A portable exe with the version in its name changes path each release [I].

**Always-on-top and the taskbar.**
- `floating` through `status` sit below the taskbar; `pop-up-menu` and higher sit above [P] https://github.com/electron/electron/blob/43-x-y/docs/api/browser-window.md .
- "Below" is done by placing the window behind `Shell_TrayWnd` [P] https://github.com/electron/electron/blob/43-x-y/shell/browser/native_window_views.cc .
- The app uses `screen-saver` (`main-simple.js:1121`), so it is above the taskbar and over full-screen apps.
- Other topmost windows can still get above it; projects re-assert `setAlwaysOnTop` on a timer [3P] https://github.com/lacymorrow/xover/pull/75 .
- Simplest safe rule: never overlap the taskbar at all [I].

**Not taking focus.** `focusable: false` also implies `skipTaskbar` on Windows [P] https://github.com/electron/electron/blob/43-x-y/docs/api/structures/base-window-options.md . Keyboard shortcuts inside the panel will not work (section 4). Older reports of focus quirks: https://github.com/electron/electron/issues/21459 [3P].

**Tray icon states.** `setImage` and `setToolTip`; use ICO [P] tray.md above. No animation API in the docs. Microsoft: do not flash the icon, no long-running animations for continuous activity, do not change it rapidly; brief subtle animation only for transitions [P] https://learn.microsoft.com/en-us/windows/win32/uxguide/winenv-notification . So: one static "live" variant, tooltip "Live: typing into <app>".

**Theme and accent.**
- `nativeTheme.shouldUseDarkColorsForSystemIntegratedUI` follows the *system* (taskbar) theme, separate from the app theme; listen to `updated`. Also `prefersReducedTransparency` [P] https://github.com/electron/electron/blob/43-x-y/docs/api/native-theme.md .
- `systemPreferences.getAccentColor()`, `accent-color-changed`, `getAnimationSettings().prefersReducedMotion` [P] https://github.com/electron/electron/blob/43-x-y/docs/api/system-preferences.md . Do not put accent-coloured text on acrylic [P] acrylic page.
- `backgroundMaterial` needs Windows 11 22H2+ [P] browser-window.md. Open or unresolved reports with frameless/transparent combinations [3P] https://github.com/electron/electron/issues/48031 , https://github.com/electron/electron/issues/47510 .

---

## 4. Ctrl + wheel font size

### How the input arrives
- `WM_MOUSEWHEEL` is documented as going to the focus window; the `MK_CONTROL` (0x0008) flag in `wParam` says Ctrl is down; one notch is 120, finer wheels send smaller values that should be accumulated [P] https://learn.microsoft.com/en-us/windows/win32/inputdev/wm-mousewheel .
- "Scroll inactive windows when I hover over them" sends it to the hovered window. On by default; registry `HKCU\Control Panel\Desktop\MouseWheelRouting`, 2 on, 0 off [3P] https://winaero.com/disable-scrolling-inactive-windows/ , https://www.top-password.com/blog/enable-or-disable-inactive-window-scrolling-in-windows-11/ .
- **If it is off, the wheel goes to the app being dictated into, and Ctrl+wheel zooms that app** [I]. Visible buttons are the fallback.
- Chromium sets `ctrlKey` from the message's own `MK_CONTROL` flag, in addition to thread key state [P] https://github.com/chromium/chromium/blob/main/ui/events/blink/web_input_event_builders_win.cc . The flag matters: `GetKeyState` only reflects key messages the thread has read [P] https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-getkeystate .
- Touchpad pinch produces wheel events with `ctrlKey` true and no key held [P] https://chromium.googlesource.com/chromium/src/+/621b3fe4c2e9821e396163f2e1cdfa2b3ffa320f%5E! . A pinch over the panel will also resize text, which is reasonable, and does not pause typing [I].

### Stopping page zoom
- Chromium turns an unhandled Ctrl+wheel into a zoom *request* [P] https://github.com/chromium/chromium/blob/main/content/browser/web_contents/web_contents_impl.cc (`HandleWheelEvent`). Electron forwards it as `zoom-changed` ('in'/'out') and does not itself change the zoom there [P] https://github.com/electron/electron/blob/43-x-y/shell/browser/api/electron_api_web_contents.cc [I on "does not"].
- Recommended: a `wheel` listener with `{ passive: false }`, call `preventDefault()` when `ctrlKey`, change a CSS font-size variable. No zoom API.
- Avoid `setZoomFactor`: zoom is shared by all windows of the same origin [P] https://github.com/electron/electron/blob/43-x-y/docs/api/web-contents.md . Avoid `setVisualZoomLevelLimits`: reported to revive a persisted zoom at startup [3P] https://github.com/electron/electron/issues/52086 . Visual (pinch) zoom is off by default [P] web-contents.md.

### What others do

| App | Behaviour | Source |
|---|---|---|
| Windows Terminal | Font size, 1 pt per wheel message, floor 1 pt, no ceiling seen in that function; Ctrl+0 resets; wheel zoom is an "experimental" setting | [P] https://github.com/microsoft/terminal/blob/main/src/cascadia/TerminalControl/ControlInteractivity.cpp , https://github.com/microsoft/terminal/blob/main/src/cascadia/TerminalControl/ControlCore.cpp , https://learn.microsoft.com/en-us/windows/terminal/customize-settings/interaction |
| Edge | Ctrl+wheel; Ctrl+0 reset; Ctrl +/- "25%" per press as Microsoft words it | [P] https://support.microsoft.com/en-us/accessibility/edge/accessibility-features-in-microsoft-edge |
| Word | Status-bar slider with -/+ and percentage; Ctrl+Plus | [P] https://support.microsoft.com/en-us/office/zoom-in-or-out-of-a-document-presentation-or-worksheet-0a0ebbed-10e7-444b-b16b-6f0c090f8ec7 . 10-500% limits [U] |
| Notepad | Ctrl+wheel, Ctrl+0, percentage in status bar | [3P] https://www.tenforums.com/tutorials/113906-change-zoom-level-text-notepad-windows-10-a.html . 10% step and 10-500% [U] |

### Suggested behaviour (design choices, [I])
- Fixed stops: 12, 14, 16, 18, 22, 28 px. Default 14. One stop per accumulated 120. Persist it.
- Hint: a "16 px" chip for about 1.5 s. (Windows Terminal Preview has a similar overlay on resize or font change [P] interaction page.)
- Reset: Ctrl+0 cannot reach a never-focused window. Do not register it globally (it would steal Ctrl+0 from the target app). Instead: click the size chip.
- Discoverability: `A-` / `A+` buttons in the expanded card, "Text size" in the tray right-click menu and Settings, and a tooltip "Ctrl + scroll to resize text".
- Consider plain wheel over the `A` chip as a no-modifier path, which avoids pausing the typing.
- While Ctrl is down show "Typing paused while Ctrl is held" (section 0).

---

## 5. Expanding and collapsing upward

### Option 1: resize with `setBounds`
- `animate` is macOS only [P] browser-window.md. A per-frame resize loop is yours to write and is not synchronised with painting [I].
- One project measured exactly one blank frame on every *shrink* (not on growth), Electron 44 / Windows 11; seven workaround builds did not remove it [3P] https://github.com/JeronimoRepetto/DwarfAI-Miners/issues/583 .
- Frameless windows with `thickFrame` can be 16x8 DIP larger than `getBounds()` says (open) [3P] https://github.com/electron/electron/issues/51679 . `thickFrame: false` removes shadow and window animations [P] base-window-options.md.
- In the app: `popup:set-height` calls `setBounds(size)` and then `positionPopup()` (`main-simple.js:1666-1675`): two steps, so a bottom-anchored window can grow downward before jumping up [I]. Send `x, y, width, height` in one call.

### Option 2: one window at expanded size, animate in CSS
- Transparent windows are not resizable, have no click-through on transparent pixels, and blur cannot reach other apps [P] https://github.com/electron/electron/blob/43-x-y/docs/tutorial/custom-window-styles.md .
- **2a, click-through:** `setIgnoreMouseEvents(true, { forward: true })` forwards mouse *moves* only; toggle it off on hover so wheel and clicks land. It installs a system-wide low-level mouse hook [P] https://github.com/electron/electron/blob/43-x-y/shell/browser/native_window_views_win.cc . Reliability reports: hover flakiness (closed, users say still present in 42) https://github.com/electron/electron/issues/30808 ; cursor flicker through 43 https://github.com/electron/electron/issues/35414 with fix unmerged https://github.com/electron/electron/pull/54201 [3P].
- **2b, `setShape(rects)`:** outside the region nothing draws and clicks fall through; no hook, no toggling. Marked experimental [P] browser-window.md. Rounded corners made from rectangles look jagged [3P] https://github.com/electron/electron/issues/51662 (which also reports white corners on focus loss with a transparent window). Set the shape to the final size before expanding, shrink it after collapsing.

**Which apps report working better on Windows 11:** I found no well-known app publishing a comparison [U]. Only the project above proposing the fixed-size window. Prototype 2b first (opaque window, DWM corners on the outer rectangle if acceptable), 2a second, and compare on a real PC at 100% and 150% scaling.

---

## Check on a real PC before building
1. Ctrl+wheel over a `focusable: false` panel while another app has focus, with inactive scrolling on and off.
2. Click Stop: does the target app keep focus?
3. `tray.getBounds()` with the icon pinned and in the overflow.
4. Acrylic versus solid while unfocused.
5. `setShape` versus click-through: flicker, corners, DPI.
6. Events fired when the taskbar is moved or auto-hide toggled.

---

## Recommended patterns (ranked)

### 1. "Edge pill that grows up", at the tray end
**Sees:** while live, a small pill 12 px above the taskbar, right-aligned above the tray: state dot, "Typing into <app>", last few words, Stop. Expand slides a card upward (about 250 ms) with more text, `A-/A+`, Stop. Drag it along the edge (snaps left, centre, right) or away; position remembered per display. Tray icon switches to a static "live" variant.
**Why:** reads as part of the taskbar without touching it; sits by the icon that owns it, like EarTrumpet; avoids the volume indicator and the middle-of-screen compose box; follows the taskbar to any edge.
**Main risk:** still covers some app content, and may collide with notifications and Quick Settings at bottom right [I, U]. Dragging and a remembered position are the mitigation.

### 2. Tray flyout that stays while live
**Sees:** clicking the tray icon raises the card from the corner; while live it does not light-dismiss; a pin keeps it after Stop; "minimise" folds it to the pill of pattern 1.
**Why:** most familiar Windows gesture, one click from the icon; same window as pattern 1, so it is cheap to add.
**Main risk:** breaks the flyout rule that clicking elsewhere closes it, and anchoring to the icon fails when it is in the overflow. Anchor to the work-area corner, not the icon.

### 3. Opt-in "docked bar" that reserves space
**Sees:** a slim full-width or partial strip directly above the taskbar while live; apps resize to make room; gone on Stop.
**Why:** the only option that covers nothing, as Live captions docked and Voice access do.
**Main risk:** needs `SHAppBarMessage` registration through koffi; every maximised window reflows on start and stop; a crash may leave the reservation behind [U]. Offer it as a setting, not the default.

**Not recommended:** a strip drawn over the taskbar itself. It is the pattern with the most concrete breakage reports.
