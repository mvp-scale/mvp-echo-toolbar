# Live panel, second version: brief for the consensus team (23 Dec 2026)

The owner ran the 3.2.17 test exe on Windows 11: "it works well". Clicks, drag and pausing are not in question.

**What they asked for, in their words:** "make it resizable and then the users can hide it where they want"; "ultra sleek so
you can hide it in a variety of areas, maybe at the header or footer of certain windows or maybe snap it to a side panel so it
shows you the text off to a side"; "we just can't create the natural joining to the task bar in the bottom, or a structure
in the top right; there's some natural places you might want to put it"; "figure out how to hide it correctly and how to put it
in the task bar area and use that line, and create a very compact layout".

**Today:** 560 x 48 bar (148 or more open), 12 px off the screen edges. Code: `app/main/live-panel-window.js` (window),
`panel-bounds.js` (placing), `live-panel-state.js` (wording), `app/renderer/app/panel/` (page). Behaviour and contract:
`_review/LIVE-PREVIEW-PLAN.md`. Pictures: `/tmp/panel-run/sheet.png`. Windows facts already researched, with sources:
`_review/full-scan/research/taskbar-tie-in.md` and `win11-look.md`. Do not research those again; cite them.

**Cannot be given up:** live must stay noticeable (it types into whatever app was targeted, so the panel is a safety light
first); the target app's name, Paused and Stop must be reachable in every size; the panel never takes focus; no words lost;
Electron 43.4 with koffi for Win32 calls, no new native module, no injection into Explorer or other apps.

## Ballot: every member answers all of these, one line each, with a confidence 0 to 1
1. Taskbar: (a) sit flush on its top edge, touching the line, no gap; (b) lie over empty taskbar space; (c) thin strip along
   the taskbar's top line that grows on hover; (d) keep the 12 px gap; (e) other.
2. Smallest form: what is in it, its height and width in px, and what makes it grow.
3. Header or footer of another app's window: (a) follow that window as it moves; (b) only be thin enough to be parked there by
   hand; (c) not at all.
4. Side panel: (a) tall narrow text column snapped to the left or right edge, floating over apps; (b) the same but reserving
   screen space (AppBar); (c) not at all. Give width and height rules.
5. Top right: how to avoid the window buttons (minimise, maximise, close) of a maximised app.
6. Resizing: which edges, minimum and maximum, and whether layout follows size by itself or by a mode button.
7. Which ONE idea here should be dropped or postponed, and why.
