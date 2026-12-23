# Layout designer: votes and layout (23 Dec 2026)

Tags: [M] measured here, [C] cited, [calc] sum of CSS values and [M] text widths, [O] my opinion. No MM3 run.
Text widths are DejaVu Sans (PIL), the fallback in `/tmp/panel-run/sheet.png`; I expect Segoe UI to be narrower (not measured).

## Ballot
| # | Confidence | Vote |
|---|---|---|
| 1 Taskbar | 0.85 | **(a)** Flush on the top edge, 0 gap, inside the work area. Not over the taskbar (breakage reports [C taskbar-tie-in.md s.2]); a sliver is too weak a safety light [O]. |
| 2 Smallest | 0.70 | **144 x 32**: state badge, "Live"/"Paused", app icon, Stop. 300 ms hover widens it to 420; click opens the card. |
| 3 Header/footer | 0.85 | **(b)** Thin enough (32) to park by hand. No following. |
| 4 Side panel | 0.75 | **(a)** Floating column, width 200 to 480 (default 240), height 200 to work area. No AppBar. |
| 5 Top right | 0.55 | Rows up to 40 high: top edge flush, right edge **146 px** in from the work-area corner. Taller: y = 40, right edge flush. |
| 6 Resizing | 0.85 | All free edges and corners; min 144 x 32, max the work area; layout follows size, no mode button. |
| 7 Drop | 0.80 | Following another app's window: z-order, minimise and move tracking for a panel whose target can change. |

## One component, by width and height
**Height** picks the frame. **Width** picks what is in the row.

| Height | Frame | Row tokens |
|---|---|---|
| 32 to 39 (default 32) | slim row | 12 px text, badge 20, plate 16, button 24 high, meter 2 px, gap 6, padding 0 4 0 6, no grip |
| 40 to 63 | bar | today's tokens: 14 px, badge 28, plate 20, button 32, meter 4 px, gap 8 [C panel.css] |
| 64 and up, width 280+ | card: row + text | lines = floor((H - row - 12) / line height), at least 1 |
| 200 and up, width 200 to 279 | column | header 52 (badge + state; icon + name), text, footer 40 (Stop, full width) |

Width 144 to 199 is offered only for heights under 64; a taller window has a 200 minimum width.

| Width (slim row) | Contents, left to right | Live needs [calc] | Paused needs [calc] |
|---|---|---|---|
| 144 to 199 "tab" | badge, state, app icon, Stop icon (28 x 24) | 120 | 141 |
| 200 to 279 "tag" | + app name, ellipsis (box = W - 145) | name "Notepad" 51, "Chrome" 47 fit | same |
| 280 to 359 | + chevron (24) | name box 105 | name box 105 |
| 360 to 419 | + "Stop" label (button 59), words if 96 px or more is free, "Type in X" | words 118 with Notepad | name hidden, icon stays: 319 |
| 420 and up | everything; count "12 waiting"; words take the rest | words 178 with Notepad | 404 |

- Drop order as it narrows: words, grip, name in Paused (before "Type in"), "Type in", "Stop" label, chevron, name.
- Never dropped: state colour, state glyph, state word, app icon, Stop.
- "Command Prompt" is 109 px at 12 px [M], so it shows whole from 254 wide; below that it is cut, full name in the tooltip.
- Why today's bar cannot just shrink: its fixed parts alone are 339 px with "Notepad" (12+6+28+32+103+74+32 + gaps + padding) [calc].
  Today's Stop button is 74 wide, which matches the picture [M sheet.png].
- "Type in X" below 360 lives in the open card (a second row above the text), not in the row.

## Finishing and words copied
| Width | Finishing | Copied | Copy failed |
|---|---|---|---|
| 144 to 199 | badge + "Finishing…" (101) | clipboard + "12 copied" + close (125) | "Failed" + "Retry", no close (about 130) |
| 200 to 319 | same | "12 words copied" + close (about 180) | "Not copied" + "Try again" + close (about 205) |
| 320 and up | same | "12 words copied, paste them anywhere" (about 300) | "Could not copy 12 words" + "Try again" |

All [calc]. Card and column keep the text above and change only the row or header.

## Colours (both themes, all sizes) [C panel.css]
| State | Light bg / fg | Dark bg / fg | Glyph and word |
|---|---|---|---|
| Live | #0067C0 / white | #60CDFF / black | mic, "Live" |
| Paused | #9D5D00 / white | #FCE100 / black | pause bars, "Paused" |
| Finishing | #EEEEEE / text | #222222 / text | outlined mic, "Finishing…", no meter |
| Copied | #EEEEEE / text | #222222 / text | clipboard, count |

Theme stays on the system (taskbar) theme, as `view().dark` does now.

## Joined to the taskbar
- Position: y = workArea bottom - height. `MARGIN` becomes 0 for all four edge snaps.
- Corners: square on all four while joined; 8 px when floating. Windows rounds all four or none, so set
  `DWMWA_WINDOW_CORNER_PREFERENCE` through koffi
  [C https://learn.microsoft.com/en-us/windows/apps/desktop/modernize/ui/apply-rounded-corners, from memory].
  Rounded top only needs a transparent window, which is not resizable [C taskbar-tie-in.md s.5].
- Border: none from DWM on the joined window. The colour fill meets the taskbar's own 1 px line
  (#C0C0C0 to #C8C8C8 light, #3E3E3F dark [C win11-look.md s.2]). Neutral states draw their own 1 px top, left and right
  border (light #00000024, dark #00000059) so grey does not vanish into the desktop.
- Meter: the 2 px strip on the **joined** edge, lying on the taskbar line and growing from the centre with the voice.
  That is how the panel "uses the line". At the top edge it sits on the top; floating, on the bottom.
- Default place: flush, right end of the work area (clock side), 360 x 32.

## Top right
Caption buttons are three of 46 x 32, so 138 wide [C win11-look.md s.5]. A 146 inset clears them by 8. The row then lies
on the title-bar line. It will cover title-bar content to the left of the buttons (many Chrome tabs, VS Code layout icons) [O].
Do not read the buttons' real position from each app: custom title bars make that unreliable [O, untested].

## Side column
- Enter: resize to under 280 wide and 200 or more high, or drag until the pointer touches the left or right edge in the
  middle half of the screen's height. The existing outline window previews 240 x full work height. Dragging off restores
  the earlier size. A drop near a corner stays a plain flush row.
- Text 14/20 (Ctrl + wheel as now), newest at the bottom, about 30 characters per line at 240 [O].
- Stop: full width x 32 at the bottom. Paused: header turns amber; "Type in X" sits above Stop.

## Hover, click, drag in the smallest form
- Stop: visible at all times, **one click, no hover**.
- Hover 300 ms: widen to 420, same height. **Stop's screen position must not move**: grow leftward from it; if there is no
  room on the left, the small form puts Stop at the left end and grows rightward. Leave 600 ms: shrink back.
- Click elsewhere (under 4 px of travel): open or close the card. Drag (4 px or more) anywhere else: move; no grip needed.
- Resize zones: 4 px edges, 8 x 8 corners, none on the joined edge. Buttons win over zones.
- Resizing and hover width go through main as one `setBounds`, like drag today (the page reports the gesture only).
- The chevron toggles between row height and the last card height.
- A hover-widened state is temporary and never saved as the user's size.

## Open doubts (check on the Windows PC first)
1. Can this frameless window be 32 high? Windows may enforce a minimum tracking height near 39 with a sizing frame [O,
   unverified]. Fallback: minimum 40, or `thickFrame: false`.
2. Flush plus DWM shadow may smear onto the taskbar (a complaint against PowerToys [C taskbar-tie-in.md s.1]), and 150%
   scaling may leave a 1 px seam from DIP rounding [O].
3. Toasts and Quick Settings open 12 px above the taskbar [C win11-look.md s.4]; a topmost flush row at the clock end covers
   about the bottom 20 px of them. A default at the left end or centre would avoid it.
4. Auto-hide taskbar: work area equals the screen, so a flush topmost panel may block the reveal
   [C taskbar-tie-in.md s.1]. Keep a 2 px gap or move up when auto-hide is on.
5. A flush row covers a maximised app's status bar (Notepad's is about 34 [C win11-look.md s.5]). That is the user's choice of
   place, but it should be said.
6. Is 144 x 32 noticeable enough on a large screen? Show the owner a mock at real size before building.
