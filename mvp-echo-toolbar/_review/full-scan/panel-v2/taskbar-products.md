# How shipping programs put a live element in the Windows 11 taskbar (source and issues, 23 Dec 2026)

## Answer
It can be done from our app, and there is no official slot: programs outside Explorer either make their window a **child** of
`Shell_TrayWnd` (FluentFlyout, TrafficMonitor, SPlayer, Deskband11Lib, TaskbarLyrics), make it **owned** by the taskbar (NetSpeedTray),
or inject (Windhawk). A child looks most native and rides along with auto-hide and full screen, but its failures land on the user's
taskbar (freezes, unclickable, widget gone). For a 200 x 32 bar placed by hand, the pattern that holds up is our **own topmost window
that is re-seated directly above the taskbar**, with NetSpeedTray's guards and no parent or owner. It blinks after a taskbar click
and sits under Start while Start is open. Nothing was run on Windows; claims are from reading source and issues.

## Comparison (links pinned to the commit read)
| Product | Mount | Free space | Staying up, restart | Known trouble |
|---|---|---|---|---|
| [FluentFlyout](https://github.com/unchihugo/FluentFlyout/blob/c77c3e4/FluentFlyoutWPF/Windows/TaskbarWindow.xaml.cs#L93-L104), C#, 5.1k stars, v2.18.1 | Child, full taskbar size, [clipped by window region](https://github.com/unchihugo/FluentFlyout/blob/c77c3e4/FluentFlyoutWPF/Windows/TaskbarWindow.xaml.cs#L299-L332); no-activate | Fixed spots by Start/centre/tray, Widgets button and tray via UIA; ignores app buttons | [HWND_TOP in the taskbar](https://github.com/unchihugo/FluentFlyout/blob/c77c3e4/FluentFlyoutWPF/Windows/TaskbarWindow.xaml.cs#L519-L527), 1.5 s timer; [TaskbarCreated](https://github.com/unchihugo/FluentFlyout/blob/c77c3e4/FluentFlyoutWPF/MainWindow.xaml.cs#L1931) | Titles with "widget": 63 open, 72 closed |
| [TrafficMonitor](https://github.com/zhongyang219/TrafficMonitor/blob/930f175/TrafficMonitor/TaskBarDlg.cpp#L1017), C++, 47k stars, V1.86 | Child; tool window, layered or DirectComposition | [Next to tray or Start](https://github.com/zhongyang219/TrafficMonitor/blob/930f175/TrafficMonitor/Win11TaskbarDlg.cpp#L14-L63), user offsets; app buttons ignored | 100 ms timer; [reopens on TaskbarCreated](https://github.com/zhongyang219/TrafficMonitor/blob/930f175/TrafficMonitor/TrafficMonitorDlg.cpp#L2593); retries a failed SetParent | [Win11 thread, 251 comments](https://github.com/zhongyang219/TrafficMonitor/issues/777); overlap and monitor bugs below |
| [SPlayer](https://github.com/SPlayer-Dev/SPlayer/blob/40d9ec6/electron/main/windows/taskbar-lyric-window.ts), **Electron** + Rust addon, archived Jun 2026 | Child, [layered, tool, no-activate](https://github.com/SPlayer-Dev/SPlayer/blob/40d9ec6/native/taskbar-lyric/src/strategy/mod.rs#L17-L40); transparent | UIA gaps left/right of buttons; hidden under 120 DIP | Event watchers; [restart re-embeds](https://github.com/SPlayer-Dev/SPlayer/blob/40d9ec6/electron/main/windows/taskbar-lyric-window.ts#L194-L205) | Focus theft, misplacement, hard clicks |
| [Deskband11Lib](https://github.com/airtaxi/Deskband11Lib/blob/6819351/Deskband11Lib.Core/TaskbarContentHostBase.cs#L226-L249), MIT, **Electron binding through koffi**, 59 stars, Jun 2026 | Child + region; ships a native DLL | UIA gaps, shares space between instances, collapses when full | 500 ms layout, [1 s taskbar poll](https://github.com/airtaxi/Deskband11Lib/blob/6819351/Deskband11Lib.Core/Internal/TaskbarWindowMonitorService.cs#L157-L183); [new window after restart](https://github.com/airtaxi/Deskband11Lib/blob/6819351/bindings/node/src/electron.ts#L53-L63) | 3 issues, all closed; young |
| [TaskbarLyrics](https://github.com/ANYNC/TaskbarLyrics/blob/089ae45/TaskbarLyrics.App/EmbeddedTaskbarAnchor.cs#L280-L320), WPF, 883 stars | Overlay first, child added later | Occupied space via UIA, auto-avoid | [Repairs order above Explorer's XAML host](https://github.com/ANYNC/TaskbarLyrics/blob/089ae45/TaskbarLyrics.App/EmbeddedTaskbarAnchor.cs#L563-L600) | Vanished on Start, covered Start button |
| [NetSpeedTray](https://github.com/erez-c137/NetSpeedTray/blob/f8e2f19/src/netspeedtray/core/position_manager.py#L2359-L2391), Python/Qt, 921 stars, v2.2.3 | Topmost, **owned** by taskbar (GWLP_HWNDPARENT), tool, no-activate | By the tray, draggable; [steps aside when app buttons reach it](https://github.com/erez-c137/NetSpeedTray/blob/f8e2f19/src/netspeedtray/core/position_manager.py#L2047-L2062) | [Re-seats when buried](https://github.com/erez-c137/NetSpeedTray/blob/f8e2f19/src/netspeedtray/core/position_manager.py#L2604-L2700); reorder hook + 1 s tick | 195 issues ever; vanishing fixed; lag report open |
| [Windhawk mods](https://github.com/ramensoftware/windhawk-mods/blob/10366d1/mods/taskbar-fluent-media-player.wh.cpp#L12) | **Injected** into explorer.exe | Can [reserve space](https://github.com/ramensoftware/windhawk-mods/blob/10366d1/mods/taskbar-media-widget.wh.cpp#L25-L33) | Inside the shell | [Overlay mode overlaps](https://github.com/ramensoftware/windhawk-mods/issues/4619) |
| [YASB](https://github.com/amnweb/yasb/blob/e01ca82/src/core/bar/appbar.py#L81-L141), [Zebar](https://github.com/glzr-io/zebar/blob/5f90d34/packages/desktop/src/common/windows/app_bar.rs) | Separate bar (AppBar API), not in the taskbar | Reserves screen space | Full-screen and restart notices | Does not answer our need |

TranslucentTB injects to restyle the taskbar and shows no element of its own ([ExplorerTAP](https://github.com/TranslucentTB/TranslucentTB/tree/release/ExplorerTAP)).

## Behaviour by mount
| | Child | Owned | Free topmost |
|---|---|---|---|
| Taskbar click | stays (same window tree) | mostly stays; [shell can still bury it](https://github.com/erez-c137/NetSpeedTray/blob/f8e2f19/src/netspeedtray/core/position_manager.py#L2530-L2541) | buried until re-seated (inference) |
| Start / Task View | stays (inference) | [under the taskbar band](https://github.com/erez-c137/NetSpeedTray/blob/f8e2f19/src/netspeedtray/core/position_manager.py#L2474-L2495) | under it |
| Full screen, auto-hide | follows the taskbar (inference; see bugs) | [code needed](https://github.com/erez-c137/NetSpeedTray/blob/f8e2f19/src/netspeedtray/utils/taskbar_utils.py#L1983-L2040) | code needed |
| Explorer restart | window destroyed or orphaned; rebuild | [destroyed with owner](https://github.com/erez-c137/NetSpeedTray/blob/f8e2f19/src/netspeedtray/views/widget/mirror.py#L244-L258) | survives (inference) |
| Explorer can stall on our hang | yes | yes | no |

Both child and owned links [join the two programs' input queues](https://devblogs.microsoft.com/oldnewthing/20130412-00/?p=4683) (Microsoft's Raymond Chen:
legal, "like juggling chainsaws"). NetSpeedTray [logs its own stalls for this reason](https://github.com/erez-c137/NetSpeedTray/blob/f8e2f19/src/netspeedtray/core/gui_stall_watch.py#L1-L10).
Virtual desktops: I saw no handling in the code read; behaviour unconfirmed for all three. Clicks and hover should work in all three
when the window covers only what it draws, and focus should stay put with no-activate (inference; child case unconfirmed on a PC).
**As apps open:** centred icons spread both ways and eat the space on each side; left-aligned icons grow rightward only. Readers of
UIA then shrink, move or hide ([SPlayer picks a side](https://github.com/SPlayer-Dev/SPlayer/blob/40d9ec6/electron/main/windows/taskbar-lyric-window.ts#L74-L134)); fixed-offset products get overlapped. Our hand placement does neither.
TaskbarCreated reaches only top-level windows, so SPlayer keeps a [hidden one to hear it](https://github.com/SPlayer-Dev/SPlayer/blob/40d9ec6/native/taskbar-lyric/src/taskbar_created_watcher.rs).

## Bugs those choices caused, and the fixes
- **Full-width child eats clicks:** [#391](https://github.com/unchihugo/FluentFlyout/issues/391) (closed, window region), [#701](https://github.com/unchihugo/FluentFlyout/issues/701) open; [PR 1126](https://github.com/unchihugo/FluentFlyout/pull/1126) still open (hit-test pass-through, region before show).
- **Explorer freezes and crashes:** [#203](https://github.com/unchihugo/FluentFlyout/issues/203), [#272](https://github.com/unchihugo/FluentFlyout/issues/272), [#368](https://github.com/unchihugo/FluentFlyout/issues/368) closed; [#1327](https://github.com/unchihugo/FluentFlyout/issues/1327), [#1362](https://github.com/unchihugo/FluentFlyout/issues/1362) open. Partial cures: [swallow six window messages](https://github.com/unchihugo/FluentFlyout/blob/c77c3e4/FluentFlyoutWPF/Windows/TaskbarWindow.xaml.cs#L122-L147), [leave the taskbar during display changes](https://github.com/unchihugo/FluentFlyout/blob/c77c3e4/FluentFlyoutWPF/MainWindow.xaml.cs#L1758-L1777).
- **Gone until restart:** [#1209](https://github.com/unchihugo/FluentFlyout/issues/1209), [#1219](https://github.com/unchihugo/FluentFlyout/issues/1219), [#1004](https://github.com/unchihugo/FluentFlyout/issues/1004) open. Windows [refuses re-parenting for seconds after a display change](https://github.com/unchihugo/FluentFlyout/blob/c77c3e4/FluentFlyoutWPF/Windows/TaskbarWindow.xaml.cs#L403-L418).
- **Overlap:** FluentFlyout [#1136](https://github.com/unchihugo/FluentFlyout/issues/1136) open; TaskbarLyrics [#64](https://github.com/ANYNC/TaskbarLyrics/issues/64) fixed by auto-avoid; TrafficMonitor [#1966](https://github.com/zhongyang219/TrafficMonitor/issues/1966) open (Widgets).
- **Monitors, DPI:** TrafficMonitor [#1290](https://github.com/zhongyang219/TrafficMonitor/issues/1290), [#858](https://github.com/zhongyang219/TrafficMonitor/issues/858) open. TaskbarLyrics [#115](https://github.com/ANYNC/TaskbarLyrics/issues/115): `Shell_TrayWnd` can be taller than the visible bar (144 vs 96 px at 200 %).
- **Electron as a child:** show [off-screen before attaching](https://github.com/airtaxi/Deskband11Lib/blob/6819351/bindings/node/src/electron.ts#L141-L151) or only the background paints; a [transparent window only shrinks](https://github.com/SPlayer-Dev/SPlayer/blob/40d9ec6/electron/main/windows/taskbar-lyric-window.ts#L49-L57); Explorer exit [skips WM_DESTROY](https://github.com/airtaxi/Deskband11Lib/blob/6819351/Deskband11Lib.Core/Internal/HostedWindowDestructionGuard.cs#L7-L9). SPlayer [#1081](https://github.com/SPlayer-Dev/SPlayer/issues/1081), [#1055](https://github.com/SPlayer-Dev/SPlayer/issues/1055), [#1085](https://github.com/SPlayer-Dev/SPlayer/issues/1085) closed; [#1088](https://github.com/SPlayer-Dev/SPlayer/issues/1088) open.
- **Overlay's own:** TaskbarLyrics [#32](https://github.com/ANYNC/TaskbarLyrics/issues/32): gone on Start/search/clock, still up over full screen; the author would not fight Start (flicker). NetSpeedTray [#314](https://github.com/erez-c137/NetSpeedTray/issues/314), [#238](https://github.com/erez-c137/NetSpeedTray/issues/238) fixed by re-seating; [#503](https://github.com/erez-c137/NetSpeedTray/issues/503), [#659](https://github.com/erez-c137/NetSpeedTray/issues/659) full-screen flapping, fixed by remembering the last reading; [#218](https://github.com/erez-c137/NetSpeedTray/issues/218) right-click lag, open.
- **Raising with HWND_TOPMOST on a timer** [clipped taskbar menus](https://github.com/erez-c137/NetSpeedTray/blob/f8e2f19/src/netspeedtray/core/position_manager.py#L2393-L2413) (measured there, for an owned window).

## The pattern that holds up
1. Keep our window: top level, exactly the bar's size, `focusable: false`, level `screen-saver` (we already do). Levels `floating` to `status` make [Electron 43.4 put it behind the taskbar](https://github.com/electron/electron/blob/v43.4.0/shell/browser/native_window_views.cc#L1190-L1201).
2. When the bar overlaps a taskbar, on the existing 200 ms look: find the taskbar afresh (primary and secondary, [owned by explorer.exe](https://github.com/SPlayer-Dev/SPlayer/blob/40d9ec6/native/taskbar-lyric/src/utils.rs#L52-L68)). If we are below it, `SetWindowPos` to just above it (`GetWindow(tb, GW_HWNDPREV)`, or HWND_TOPMOST if none), no move, size or activate. Menus above the taskbar stay above us.
3. Do nothing while the taskbar is not topmost. Hide when the foreground window covers the whole monitor (not desktop, shell or ours), with two agreeing readings. Hide or slide with an auto-hiding taskbar.
4. Centre in the strip between screen bounds and work area, not in the `Shell_TrayWnd` rectangle. Our code [clamps to the work area](/home/corey/projects/mvp-echo-toolbar/mvp-echo-toolbar/app/main/live-panel-window.js) today (lines 95-99 and 279), which must change.
5. All of this is user32 calls through koffi: no DLL of ours, no injection, no signature.

**Known failures that remain:** a blink of up to 200 ms after a taskbar click; hidden under Start/Search while open, including when dictating
into Start search; covers whatever icons it is parked on (accepted by the owner); virtual desktops untested. No unsigned portable exe can
sit above Start: that band [needs UIAccess, signed and installed under Program Files](https://github.com/owenpkent/alpha-osk/pull/166).

**Test on the owner's PC:** taskbar click, Start, right-click an icon, F11 video, auto-hide, Explorer restart, 150 %, second monitor, desktop switch.

## Vote
Copy NetSpeedTray's **re-seat and guard rules**, not its mount: free topmost window, no SetParent, no owner link. **Confidence 0.7.**
If the blink bothers the owner, add the owner link next (one call), and accept the shared input queue and a rebuild after Explorer restarts.
Do not use SetParent or Deskband11Lib now (0.8): the gain is look and Start-menu survival, the risk is freezing the owner's taskbar.
My doubt: NetSpeedTray added the owner link because re-raising alone was not enough for an always-on widget; ours shows only during a session.
