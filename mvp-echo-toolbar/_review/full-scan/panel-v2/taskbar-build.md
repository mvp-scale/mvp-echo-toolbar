# Mounting the live bar in the Windows 11 taskbar (23 Dec 2026)

Nothing was run on Windows. [src] read in source or a Microsoft page; [rep] third-party project report, not reproduced; [inf] my inference; [U] unconfirmed. No MM3 runs.
E = Electron [v43.4.0](https://github.com/electron/electron/tree/v43.4.0); Cr = Chromium [150.0.7871.224](https://chromium.googlesource.com/chromium/src/+/refs/tags/150.0.7871.224/) (its pin). Background: `../research/taskbar-tie-in.md`, `engineer.md` F1-F4.

## Three patterns
| | A. free topmost overlay | B. owned by the taskbar | C. child of the taskbar |
|---|---|---|---|
| Calls | `focusable:false`, `screen-saver` level; re-raise with `SetWindowPos` | A + `SetWindowLongPtrW(h, GWLP_HWNDPARENT, tray)` + one raise ([documented for owners](https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-setwindowlongptrw); Chromium [does the same](https://chromium.googlesource.com/chromium/src/+/refs/tags/150.0.7871.224/ui/views/win/hwnd_message_handler.cc) in `SetParentOrOwner`) | `WS_CHILD`, [`SetParent`](https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-setparent), probably `WS_EX_LAYERED` |
| Z-order | Fights Explorer; Start moves the taskbar to a higher band that topmost cannot pass [rep [1](https://github.com/AndrewQng/DynamicRust/pull/6)] | An owned window is [always above its owner](https://learn.microsoft.com/en-us/windows/win32/winmsg/window-features#owned-windows); follows into Start's band [rep [1](https://github.com/AndrewQng/DynamicRust/pull/6), [2](https://github.com/zhoupengjie/Wakuwaku/pull/108)] | Inside the taskbar, clipped to it |
| Rendering | As today | As today [inf] | Risk: plain child invisible or deaf; hosted web view drew nothing until re-placed [rep [2](https://github.com/zhoupengjie/Wakuwaku/pull/108)]; Electron bounds become parent-relative [inf] |
| Input queues | Separate | **Attached**: Microsoft's [Chen](https://devblogs.microsoft.com/oldnewthing/20130412-00/?p=4683): legal, but parent *or owner* across threads joins their input queues, "very difficult to manage" | Attached, same; drag calls `SetCapture`, reported to freeze Explorer [rep [3](https://github.com/CodeZeno/Claude-Code-Usage-Monitor/pull/39)] |
| DPI | Per monitor | Same as A | Cross-process `SetParent` can [force-reset DPI awareness](https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-setparent) if the two differ |
| Explorer restart | Window survives | Owned windows are [destroyed with the owner](https://learn.microsoft.com/en-us/windows/win32/winmsg/window-features#owned-windows); after a crash of another process [U] | Destroyed [rep [2](https://github.com/zhoupengjie/Wakuwaku/pull/108)] |
| Explorer or our app hangs | No coupling | May stall the other (attached input) [inf] | Same, worse |
| Focus | `WS_EX_NOACTIVATE` gives `MA_NOACTIVATE` [src Cr `OnMouseActivate`] | Same [inf] | [U] |

**Choice: B, only while the bar is on the taskbar; A as the switchable fallback. Reject C.**

## Build steps (B)
1. Bar window: add `thickFrame:false` (engineer F2) and `type:'toolbar'` (sets `WS_EX_TOOLWINDOW`, [E line 415](https://github.com/electron/electron/blob/v43.4.0/shell/browser/native_window_views.cc#L415)); keep `focusable:false`.
2. New `app/main/inject/taskbar-win32.js` (koffi): `FindWindowW/ExW`, `SetWindowLongPtrW`, `SetWindowPos`, `GetWindowRect`, `WindowFromPoint`, `GetAncestor`, `MonitorFromWindow`, `GetMonitorInfoW`, `IsZoomed`, `RegisterWindowMessageW`, `SHAppBarMessage`. Load failure or switch `--no-taskbar-bar`: the bar stays on the line above. HWND = `getNativeWindowHandle().readBigUInt64LE()`.
3. `panel-bounds.js`: `place()` and `drag()` clamp to the work area, which is why the owner could not drop it on the taskbar. Add a `taskbar` anchor that is allowed in the monitor bounds. Only the user's drop sets it.
4. Pick the taskbar of the drop's monitor: `Shell_TrayWnd`, else each `Shell_SecondaryTrayWnd`. Read its rect every time (physical px; convert with `screen.screenToDipRect`). Never assume 48.
5. Dock only if the bar is horizontal (width > height), auto-hide is off, thickness >= 28 DIP. Bar height = min(32, thickness), centred. Right end <= left edge of `TrayNotifyWnd`.
6. Attach, in this order: `setBounds`, `setAlwaysOnTop(true,'screen-saver')`, `showInactive()`, set owner, `SetWindowPos(h, HWND_TOPMOST, …, 0x0213)` (NOMOVE, NOSIZE, NOACTIVATE, NOOWNERZORDER).
7. While owned, never call `moveTop()` or `setAlwaysOnTop()`: Chromium omits `SWP_NOOWNERZORDER` [src Cr `SetAlwaysOnTop`], so they can reorder the taskbar.
8. Clear the owner (set 0) at `drag-start`, on hide, on full screen and before destroy. Re-attach at drop. This also limits how long input queues stay joined.
9. Poll every 200 ms while docked, act only on change: taskbar and tray rects, auto-hide, full screen, hit test (`GetAncestor(WindowFromPoint(centre), GA_ROOT) == ours`). B needs **no koffi callback**.
10. `TaskbarCreated`: `RegisterWindowMessageW`, then `hiddenWindow.hookWindowMessage` ([Microsoft](https://learn.microsoft.com/en-us/windows/win32/shell/taskbar): also sent on a primary DPI change, so make it repeatable). Wait for `Shell_TrayWnd`, re-attach.
11. `live-panel-window.js`: `lost('closed')` does not rebuild today (only `render-process-gone` does). Rebuild on `closed` while a session is on.
12. `GetParent` returns an owner [only for `WS_POPUP` windows](https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-getparent); ours is Electron `TYPE_WINDOW`, so Chromium's `GetParent` checks should not change [inf].

## Free space, events, koffi
- Tray left end: `GetWindowRect(TrayNotifyWnd)`, microseconds [inf]; it spans the notification area [rep [4](https://github.com/borferkic/BT-Device-Battery-Info/issues/2)].
- App icons' right end: no window rectangle per icon (XAML). Only UI Automation over COM: 29-121 ms per full read, duplicated change events [rep [5](https://github.com/knausj85/Windows-Hinting/issues/81)]. Not in v1: the owner places by hand. If icons grow under the bar it stays; he drags it. If added later: off the main thread, hop to the line above with a 2 s debounce.
- A only: `EVENT_OBJECT_REORDER` hook beat a 200 ms timer (0-14 ms against 90-220 ms to recover; no Start or flicker test) [rep [6](https://github.com/E4crypt3d/netr/pull/2)].
- [`SetWinEventHook`](https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-setwineventhook) out of context needs a message loop and calls back on that thread. koffi needs `koffi.register` for later calls; other threads are [queued to the main one](https://koffi.dev/callbacks); main-thread calls outside a JS call since [2.7.4](https://koffi.dev/changelog). Under Electron's pump [U].
- COM through koffi: read the vtable with `koffi.decode`, call with [`koffi.call`](https://koffi.dev/pointers); slot numbers by hand [inf].

## Situations
| Situation | What our code does |
|---|---|
| Click on the bar | No activation; typing target keeps the cursor |
| Click on taskbar, clock, overflow; Start opens | Nothing: ownership holds the order. Hit test logs a burial; XAML pop-ups are raised separately [rep [6](https://github.com/E4crypt3d/netr/pull/2)], so [U] |
| App icons grow under it | Stays, covers them; user drags it |
| Tray grows | Shift left by the overlap |
| Full screen (video, game, F11) | Front window covers the bar's monitor, is not `IsZoomed`, is not desktop or shell: clear owner, hide; restore after. [No notification exists](https://learn.microsoft.com/en-us/windows/win32/api/shellapi/nf-shellapi-shqueryusernotificationstate) from that API, so poll |
| Auto-hide on (`ABM_GETSTATE`) | No dock. Sit one taskbar height above the screen edge so it can slide out |
| Explorer restart | Rebuild window, wait for `TaskbarCreated`, re-attach (steps 10, 11) |
| Explorer hung / our main thread busy | No sync UIA or `SendMessage` to Explorer; log event-loop delay |
| Monitor added or removed, scaling change | Recompute from that monitor's taskbar; none there: float |
| Taskbar at a side | No dock; sit beside it. At the top: dock works the same |
| Small or tablet-collapsed taskbar | Follows step 5; real heights [U] |
| Virtual desktop switch | Nothing needed for the bar (below) |
| Win+D, lock, sleep | Poll and `displaysChanged()` re-place it; Win+D behaviour [U] |

## Virtual desktops
- **Bar and outline cannot pull the user to another desktop**: `showInactive()` gives `SW_SHOWNOACTIVATE`, never `Activate()` [src Cr `Show`]. They are `WS_EX_NOACTIVATE` [src Cr [`widget_hwnd_utils.cc`](https://chromium.googlesource.com/chromium/src/+/refs/tags/150.0.7871.224/ui/views/widget/widget_hwnd_utils.cc)]; such windows are reported to be on no desktop, so shown on all [rep [7](https://github.com/stefan1575/game-backdrop/pull/41)]: **unconfirmed**. Topmost alone does not do that.
- **Tray popup can, plausibly: unconfirmed.** `show()` then `focus()` both reach `SetForegroundWindow` [src [E line 600](https://github.com/electron/electron/blob/v43.4.0/shell/browser/native_window_views.cc#L600), Cr `Activate`], and [a foreground window takes the user to its desktop](https://devblogs.microsoft.com/oldnewthing/20171002-00/?p=97116). The popup is neither tool nor no-activate (`skipTaskbar` only removes the button), so it can hold a desktop. Open: whether a hidden, reshown window keeps the old one.
- Also reached with no tray click: `countdown:update` calls `show()` and `focus()`; so does a second launch.
- **Fix:** `type:'toolbar'` on the popup, and `showInactive()` for the countdown. Fallback: a new popup per open, as [Microsoft advises](https://learn.microsoft.com/en-us/windows/win32/api/shobjidl_core/nn-shobjidl_core-ivirtualdesktopmanager); or `IVirtualDesktopManager::MoveWindowToDesktop`. The hidden capture window is never shown.
- The owner's words were "pulled away ... from opening up a browser". `app/` has no `openExternal` or `window.open`, so that event may not be this app. Ask what was on screen.

## PROBE
Switch `--taskbar-probe` adds tray items: **Bar A / Bar B / Bar C / Off / Stall 5 s** (blocks the main thread). It shows a dummy 200 x 32 bar on the taskbar; no dictation needed.
**Logs** (on change, no text): mode, owner, asked and real rect, scaling, hit test and longest buried time, `DWMWA_CLOAKED` of bar and popup, front window class, full-screen verdict, auto-hide, `TaskbarCreated`, `closed`, bar clicks, max main-thread delay.
**Owner, about 15 min, at his scaling; A then B (C last, save work first):** (1) type in Notepad, click the bar five times; (2) click empty taskbar, Start, clock, overflow, closing each; (3) full-screen a video; auto-hide on, off; (4) open the tray popup, go to desktop 2, check the bar, click the tray icon; repeat with `type:'toolbar'` (tray item **Popup fix**); (5) Stall 5 s, at once click the taskbar; (6) Task Manager, restart Windows Explorer.
**Pass:** drawn, clickable, cursor stays in Notepad; never buried over 1 s; bar back within 5 s of Explorer restart; no desktop jump with the popup fix; taskbar answers during the stall; normal main-thread delay under 200 ms.
**Decide:** B if it passes all. If B only freezes the taskbar in the stall and normal delay stays low: owner's call, B or A. A if B fails and A is never stuck buried after Start. C only if both fail and C passes all. Otherwise stay on the line above.

## Vote
**B (owned by the taskbar, detached whenever it leaves it). Confidence 0.6.** Weakest points: joined input queues with Explorer, and the z-order evidence is third-party only.
