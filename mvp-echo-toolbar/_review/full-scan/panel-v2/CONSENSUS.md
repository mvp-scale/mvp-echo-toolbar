# Live panel, second version: what the team decided (23 Dec 2026)

Three members voted blind on `BRIEF.md`: designer, engineer, sceptic (files beside this one). No MM3 run was made by any
of them. "Settled" lines are the lead's call where they differed.

| Question | Votes | Decision |
|---|---|---|
| Taskbar | all (a) | Sits flush on the taskbar's top line, square corners, no gap; the voice line lies on that line. Never over the taskbar |
| Smallest form | 144 x 32, 240 x 32, 200 x 28 | Settled: **200 x 32**. State shape, "Live" or "Paused", app icon and name, Stop. No dictated words |
| Growing | hover 300 ms; hover; click or 500 ms rest | Settled: 500 ms rest, to 420 wide, away from Stop, which never moves. Chevron opens the text card |
| Header or footer | all (b) | Thin enough to park there by hand; does not follow the window |
| Side | all (a) | Floating text column, 280 wide (200 to 480), 60 % of the height; flush left, 16 px in on the right for the scroll bar. Reserving screen space: later, if at all |
| Top right | 146 in; 48 down; 150 in | Settled: a thin row touches the top, 150 px in, clear of the window buttons. Taller forms start 48 px down |
| Resizing | all: layout follows size | Both ends, and the free top or bottom edge. 200 x 32 up to the work area. An outline while dragging, applied on release (no flicker) |
| Default place | clock end; clock end; 384 px in | Settled: 384 px in, so notifications and Quick Settings stay free. The corner is still a snap spot |
| Dropped | following a window (2), lying over the taskbar (1) | Both dropped |

## Overruled by the owner (23 Dec, on trying the mockup)
"I can't put it over the taskbar. It won't let me." It must be allowed. Placed by hand, never by itself: the app does not look
for free space, which was the engineer's main objection. 32 px high, centred in the taskbar, no widening on rest (it would
cover icons); the arrow opens the text upward and the row stays put. The default stays on the line above. To solve in the build:
stay above the taskbar after the user clicks it, get out of the way of full-screen apps, an auto-hiding taskbar, Explorer restarts.

> **Outcome (3.2.19):** the owner used the free window: "works really well". The owned mode and its test menu are removed.

## In the taskbar: how (research 23 Dec: `taskbar-official.md`, `taskbar-products.md`, `taskbar-build.md`)
Nothing here has run on Windows. No official slot exists (official, 0.85). All three reject injection and making the bar a child
of the taskbar (freezes, eaten clicks). They split on the last step: products votes a free topmost window put back above
the taskbar on the 200 ms check (0.7); build votes the same window owned by the taskbar (0.6).
**Lead's call: free window first, owner link as a second mode in the same test exe.** The free one cannot stall Explorer.
Its known price: a blink of up to 200 ms after a taskbar click, and it sits under Start and Search while they are open.
The probe in `taskbar-build.md` decides, without its child mode. Also in that exe: the tray popup's virtual-desktop fix
(`type:'toolbar'`; `showInactive()` for the countdown), cause unconfirmed.

## Safety rules that come with it
- State is a shape and a word as well as a colour: our blue and amber are almost equally bright (1.08 to 1, sceptic).
- Paused always names the waiting app. The 3.2.17 bar drops it when "Type in" shows: fix.
- Switching the setting off during a session, or a second page crash, must not send waiting words to the next window
  (it does today, by the sceptic's and the lead's reading of `pinWindow`): the setting applies from the next start; after a crash the words are held.
- Drop order when narrow: words, Stop's label, count, "Type in", chevron. Never the state, the name or Stop.
- With an auto-hiding taskbar keep a gap, so the taskbar can still slide out.

## To prove on the owner's PC, at their scaling
1. `thickFrame: false` removes an invisible border of about 8 px that would otherwise probably swallow clicks on the taskbar's top.
2. A 32 px high window really is 32 px (old Electron reports say about 39 at least; fallback 40).
3. No gap or overlap at 125 or 150 %.

## Open
- Waiting words after a long pause (say over 60 s and 40 words) are typed at once on return. Ask first? (sceptic)
- Pausing sees windows, not browser tabs or fields.
