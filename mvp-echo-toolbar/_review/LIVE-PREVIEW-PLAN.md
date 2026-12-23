# Live panel: build plan (3.2.17 test build)

> **Superseded in part (3.2.19).** Still true: targeting, pausing, leftovers, window rules. Replaced by `full-scan/panel-v2/ONE-LINE-PLAN.md`:
> the look, the sizes, the view's fields and the `toggle` action. The code's own headers are the contract now.

_2026-12-23 · replaces the 22 Dec "live preview window" plan (in git history, `f644f8a`) · paths relative to `mvp-echo-toolbar/` · Electron 43.4.0_
_Look: `full-scan/mockups/live-panel-win11.html`. Facts: `full-scan/research/`._

**Goal.** While live typing runs, the user can always see that it is on, which app gets the words, and how to stop it.
Reading the text comes second. Words never land in a window the user merely clicked on. Settings stay in the tray popup.

## Behaviour

| Event | Panel | Words |
|---|---|---|
| Live starts | Blue bar, 12 px above the taskbar at the clock end (or where the user left it), shown without focus. "Starting..." until the first microphone sound level arrives, then "Listening..." | The window in front at the key press is the target |
| Speaking | Newest words at the right, level meter on the edge | Typed into the target |
| Another window comes to the front | Amber: "Paused - 11 words waiting", "Type in <app>" | Listening goes on, typing waits |
| Back to the target | Blue | Waiting words typed, in order |
| "Type in <app>" | Blue, new target | Waiting words typed there |
| The other window runs as administrator, or is the desktop, taskbar or MVP-Echo itself | Amber, no "Type in" button; administrator is said in words | Wait |
| A modifier key is held | Chip "Key held, typing waits" | Wait |
| Stop (panel, hotkey, tray) | "Finishing...", then "Live typing is off"; leaves after 4 s, not while the pointer is on it | Last words typed into the target if it is in front |
| Stop with words left over, for any reason | "9 words copied, paste them anywhere"; stays until looked at | Leftover words on the clipboard; the whole text is in the tray popup |
| The clipboard refuses the leftover words (5 tries over about a second) | "Could not copy 9 words. Click to try again"; stays; the words are kept in memory until the next start | Not lost, not claimed as copied |
| Quit with words left over | - | Written to the clipboard on the way out |
| New start while an old panel shows | Reused in place, no hide, no move | |
| Setting off | No panel, and typing follows the focus as in 3.2.16 (nothing could show a pause) | |

## Rules kept from the reviewed plan
- Main owns all state and all arithmetic; the page draws the last snapshot and reports pointer gestures without coordinates.
- Any `active:false` ends the session. A start is `active:true` with `seq === 0`. A blank end keeps the settled words.
- Drag: button 0 only; ended by pointerup, pointercancel, lostpointercapture or a move with no button. Saved only after a
  real move (over 4 px). An open drag is dropped at start, hide, display change and page crash.
- Never `getBounds()` (Electron issue 55245): main keeps the size. One `setBounds` per change. 1 px nudge after every show (PR 3058).
- `focusable:false`; the switch `panelNoFocus` (`--no-panel-no-focus`) is the way back if clicks do not arrive.
- Only the panel's own page may send its channels. Dictated text is never logged.
- Place is stored in `live-panel.json`. The screen is the one nearest to the stored place; no display id is stored.

## Review
MM3-0031 (this plan): goal pass 0.80, route "build now" 0.71, targeting and overwrite questions pass; gate failed on the
clipboard-failure gap (0.69), now the two rows above, and on "testable without a Windows PC" (0.28): the pure rules are,
real clicks and focus are not, hence the owner's checks below.

## Contract
- `live-panel:state` (push) and `live-panel:get-state` (ask): the view, below. `live-panel:level` (push): 0..1.
- `live-panel:action` (page to main) `{type}`: `drag-start drag-move drag-end hover-on hover-off stop type-here toggle close bigger smaller size-reset copy-again`.
- `live-panel:reset-position` (Settings). `live:level` (capture page to main), at most 10 per second.
- View: `{mode: 'live'|'paused'|'finishing'|'done', typed, rest, waiting, message, copied, target: {name, icon}|null,
  front: {name}|null, hint, retry, open, dir: 'up'|'down', size, lineHeight, canGrow, canShrink, sizeNote, dark, stopKey}`.
  `front` is set only when "Type in" may be offered.

## Files
| File | One job |
|---|---|
| `app/main/live-panel-state.js` (pure) | Session events and typer status in, view out |
| `app/main/panel-bounds.js` (pure) | Place, size, snapping, growth direction |
| `app/main/live-panel-window.js` | The two windows (panel, snap outline), drag, leave timers, saving |
| `app/main/live-finish.js` | Leftover words to the clipboard, and the capture page's later copy does not overwrite them |
| `app/main/app-names.js` (pure) | `chrome.exe` to "Chrome"; which windows cannot take text |
| `app/main/live-type/live-typer.js` | Target window: pause, resume, retarget, leftover |
| `app/main/live-ipc.js`, `live-control.js`, `main-simple.js` | Wiring; the panel's Stop drains like the hotkey |
| `app/preload/panel-preload.js`, `app/renderer/panel.html`, `app/renderer/app/panel/*` | The page |
| `PopupApp.tsx`, `SettingsPanel.tsx` | Popup stops hosting live text; "Reset position" beside the switch |

## Not in this build
Browser tab changes inside one window; accent colour from Windows (fixed Windows blue, so it can never look like the amber);
fade in and out; new tray icons; reserving screen space.

## The first exe must prove, on the owner's PC
1. Clicks and drags reach the panel and the app being typed into keeps its cursor.
2. The panel stays put over ten starts and stops.
3. Switching windows pauses; switching back types the waiting words.
4. Ctrl + wheel over the panel changes the text size.
