# Windows engineer: ballot and feasibility (23 Dec 2026)

Nothing was run on Windows. `[source]` = read in the cited code or doc; "unconfirmed" = my inference. Chromium links are `main`, not pinned to the shipped build. Research files are cited as R-tie (`research/taskbar-tie-in.md`) and R-look (`research/win11-look.md`). No MM3 runs.

## Ballot
| # | Vote | Conf. |
|---|---|---|
| 1 | **(a) flush on the top edge**, square corners, after the invisible-border fix (F1); auto-hide taskbar gets a small offset instead | 0.75 |
| 2 | **32 high x 240 wide**: state colour and level line, "Live"/"Paused", target icon and name, Stop. Hover, pause or a notice grows it to the 48 bar. No 4 to 6 px strip: it cannot show the name or Stop | 0.65 |
| 3 | **(b) thin enough to park by hand**; following a window is a later round | 0.8 |
| 4 | **(a) floating column**, no AppBar. Width 240 to 480 (default 280); height 240 up to the work area (default 60 %); snaps flush left or right; header row keeps name and Stop | 0.8 |
| 5 | Dock flush right with the top at **work-area top + 48**, under the title bar; no per-app detection | 0.75 |
| 6 | **Side edges, the edge away from the dock, and their corner**; min 240 x 32, max the work area; layout follows size (under 80 high = row, 80+ = card, under 360 wide and 240+ high = column); chevron stays as a two-height shortcut; outline while dragging, one `setBounds` on release | 0.7 |
| 7 | **Drop "lie over empty taskbar space"**: no cheap way to find the space, and most breakage reports (R-tie 1 and 2) | 0.85 |

## Findings that change the design
- **F1. The panel window is bigger than it looks.** A frameless window with `thickFrame` (today's default) has invisible non-client insets on left, right and bottom, about 8 px at 100 % (none on top). `setBounds` compensates, so the picture is placed right, but the HWND reaches past it. [source: [win_frame_view.cc `RestoredFrameBorderInsets`](https://github.com/electron/electron/blob/v43.4.0/shell/browser/ui/views/win_frame_view.cc), [tree host `GetClientAreaInsets`](https://github.com/electron/electron/blob/v43.4.0/shell/browser/ui/win/electron_desktop_window_tree_host_win.cc); matches issue 51679 in R-tie]. Flush on the taskbar, that band probably swallows clicks on the top of the taskbar (unconfirmed). Today's 12 px gap hides it.
- **F2. Fix: `thickFrame: false`.** Window equals picture; Electron strips `WS_CAPTION`/`WS_THICKFRAME` and sets corners to do-not-round; shadow and window animations go [source: [native_window_views.cc](https://github.com/electron/electron/blob/v43.4.0/shell/browser/native_window_views.cc), [options](https://github.com/electron/electron/blob/v43.4.0/docs/api/structures/base-window-options.md)]. Draw the 1 px border in CSS. When floating, rounding can be turned back on with `DwmSetWindowAttribute` through koffi.
- **F3. Top-two-corners-only is not a DWM option** (only default, none, round, small) and regions or per-pixel alpha disable DWM rounding [source: [rounded corners](https://learn.microsoft.com/en-us/windows/apps/desktop/modernize/ui/apply-rounded-corners)]. Choose square (snapped windows are square too), or `transparent: true` with CSS radius `8 8 0 0`: no DWM shadow, and transparent areas do not pass clicks [source: [limitations](https://github.com/electron/electron/blob/v43.4.0/docs/tutorial/custom-window-styles.md)].
- **F4. "Use that line" is nearly free:** the 4 px level meter is already the row's bottom edge (`panel.css .meter`); flush, it lies on the taskbar line.

## Feasibility
| Item | Rating | Effort | Notes and sources |
|---|---|---|---|
| Size floor, 32 high | needs PC test | S | Electron reports a floor of about 39 px at 100 %, higher with scaling, closed not planned ([32171](https://github.com/electron/electron/issues/32171), [32302](https://github.com/electron/electron/issues/32302); old versions). Current Chromium writes `ptMinTrackSize` from the window's own minimum, which for `resizable:false` is the size asked for, so it may be gone ([OnGetMinMaxInfo](https://github.com/chromium/chromium/blob/main/ui/views/win/hwnd_message_handler.cc), Electron `SetBounds`; [MINMAXINFO](https://learn.microsoft.com/en-us/windows/win32/api/winuser/ns-winuser-minmaxinfo)) |
| 4 to 8 px strip | avoid | M | If ever wanted: a normal window clipped with [`setShape`](https://github.com/electron/electron/blob/v43.4.0/docs/api/browser-window.md) (experimental, clicks fall through outside) |
| Shadow and corners off | works now | S | F2, F3. Border colour can be removed with `DWMWA_COLOR_NONE` ([DWM attributes](https://learn.microsoft.com/en-us/windows/win32/api/dwmapi/ne-dwmapi-dwmwindowattribute)) |
| Flush at 100/125/150 % | needs PC test | S | DIP work area and size are rounded outward (`ScaleToEnclosingRect`), origin separately ([screen_win.cc](https://github.com/chromium/chromium/blob/main/ui/display/win/screen_win.cc)): 1 px gap or overlap is possible on some heights. Fallback: final `SetWindowPos` in physical pixels from the monitor's `rcWork` |
| Auto-hide taskbar | needs PC test | S | Work area equals screen, so flush covers the reveal edge (R-tie 2). Detect with `ABM_GETSTATE` (R-tie 3) and stand off; Chromium itself leaves a thin band for maximised windows (`OnNCCalcSize`) |
| Taskbar on top or sides | works now | S | Derive the edge from bounds minus work area (R-tie 3) |
| Z-order at the line | works now | S | `screen-saver` level is above the taskbar (R-tie 3). Touching without overlap avoids the contest. Toasts and Start against it: unconfirmed |
| Over empty taskbar space | avoid | L | The appbar API gives only the whole taskbar rectangle ([taskbar](https://learn.microsoft.com/en-us/windows/win32/shell/taskbar)). Buttons would need [UI Automation](https://learn.microsoft.com/en-us/windows/win32/winauto/entry-uiauto-win32) (COM through koffi), re-read whenever apps open. Clicks on the panel never reach the taskbar. In full screen we would stay on the video. An Explorer restart is announced by `TaskbarCreated` (same page; hookable with `hookWindowMessage`) |
| Resize, outline then one `setBounds` | works now | M | Page pointer gestures already work; `SetBounds` moves min and max with the size on non-resizable windows (Electron source above). Record needs width and height; `panel-bounds.js` has `WIDTH` fixed |
| Resize live, left or top edge | needs PC test | M | Old frame shows at the new origin. Chromium's mitigation (`WVR_REDRAW`) is skipped when the top or left inset is 0, as here (`OnNCCalcSize`). One blank frame on shrink reported (R-tie 5) |
| Native edge resize (`resizable:true`) | avoid | M | Unconfirmed on a no-activate window, and it brings the insets back |
| Follow a window | needs PC test, later | L | [`SetWinEventHook`](https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-setwineventhook) out of context: needs a message loop, asynchronous; koffi allows main-thread callbacks outside a JS call ([2.7.4](https://koffi.dev/changelog)). Lag of a frame or more likely; the 200 ms poll would visibly trail. `DWMWA_EXTENDED_FRAME_BOUNDS` is physical pixels ([GetWindowRect](https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-getwindowrect)); convert with `screen.screenToDipRect` |
| Follow: hard cases | avoid for now | L | Maximised has no outside, so header or footer covers the app's own bars. Minimised or covered target: a safety light must not vanish, so it must jump home. Making the target our owner window is legal but hard to manage ([Chen](https://devblogs.microsoft.com/oldnewthing/20130412-00/?p=4683)) |
| AppBar side strip | avoid | L | [`SHAppBarMessage`](https://learn.microsoft.com/en-us/windows/win32/shell/application-desktop-toolbars): notices are window messages (`hookWindowMessage`, no koffi callback); must `ABM_REMOVE`; full-screen and taskbar changes to handle. After a crash, cleanup is undocumented. Maximised apps reflow at every start and stop, under the typing. `place()` would also see a work area already minus our own strip |
| Top right under title bar | works now | S | 48 clears 32 and 48 px title bars (R-look 5) |
| Read the real caption buttons | avoid | M | `DWMWA_CAPTION_BUTTON_BOUNDS` is window-relative and may be empty; apps that draw their own buttons probably give nothing useful (unconfirmed). On the title line instead: 3 x 46 = 138 px allowance, but tabs and search boxes live there too |

## Only the owner's PC can prove (at 100 % and 150 %)
1. Today's build: put the panel near the taskbar and check whether clicks just outside its left, right and bottom edges are swallowed (F1).
2. With `thickFrame:false`: does a 32 px window really come out 32 px (compare `GetWindowRect`), still take clicks, and not take focus?
3. Flush on the taskbar: any gap or overlap; does clicking the taskbar or opening Start ever bury or clip the panel?
4. Auto-hide on: does the taskbar still slide out under a docked panel?
5. Only if live resizing is wanted over outline-then-release: flicker when dragging the left or top edge.
