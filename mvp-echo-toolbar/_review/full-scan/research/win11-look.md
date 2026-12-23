# Windows 11 look reference (24H2 / 25H2 era) for an HTML/CSS desktop mockup

All sizes are CSS px at 100% scaling (= Windows "effective pixels"). Build the mockup on a 1920x1080 stage and scale the whole stage to fit the viewer's screen (`transform: scale()`), never the individual parts. Researched 2026-12-22.

Evidence tags:
- **[SRC]** Microsoft open-source code. **[DOC]** Microsoft documentation.
- **[MS-IMG]** pixel-measured from a Microsoft screenshot (about +/-2px).
- **[3P]** third party. **[3P-IMG]** pixel-measured from a third-party screenshot.
- **[EST]** estimate or recollection. Not verified. Tune by eye.

Sources (cited by key):

| Key | URL |
|---|---|
| S-COL | https://github.com/microsoft/microsoft-ui-xaml/blob/main/controls/dev/CommonStyles/Common_themeresources_any.xaml |
| S-ACR | https://github.com/microsoft/microsoft-ui-xaml/blob/main/controls/dev/Materials/Acrylic/AcrylicBrush_themeresources.xaml |
| S-ACRH | https://github.com/microsoft/microsoft-ui-xaml/blob/main/controls/dev/Materials/Acrylic/AcrylicBrush.h |
| S-BTN | https://github.com/microsoft/microsoft-ui-xaml/blob/main/controls/dev/CommonStyles/Button_themeresources.xaml |
| S-SLD | https://github.com/microsoft/microsoft-ui-xaml/blob/main/controls/dev/CommonStyles/Slider_themeresources.xaml |
| S-TGL | https://github.com/microsoft/microsoft-ui-xaml/blob/main/controls/dev/CommonStyles/ToggleSwitch_themeresources.xaml |
| S-SCR | https://github.com/microsoft/microsoft-ui-xaml/blob/main/controls/dev/CommonStyles/ScrollBar_themeresources.xaml |
| S-TAB | https://github.com/microsoft/microsoft-ui-xaml/blob/main/controls/dev/TabView/TabView_themeresources.xaml |
| S-CMP | https://github.com/microsoft/microsoft-ui-xaml/blob/main/controls/dev/dll/DensityStyles/Compact.xaml |
| S-FLY | https://github.com/microsoft/microsoft-ui-xaml/blob/main/controls/dev/CommonStyles/FlyoutPresenter_themeresources.xaml |
| D-LAY | https://learn.microsoft.com/en-us/windows/apps/design/signature-experiences/layering |
| D-GEO | https://learn.microsoft.com/en-us/windows/apps/design/signature-experiences/geometry |
| D-TYP | https://learn.microsoft.com/en-us/windows/apps/design/signature-experiences/typography |
| D-MOT | https://learn.microsoft.com/en-us/windows/apps/design/signature-experiences/motion |
| D-TTL | https://learn.microsoft.com/en-us/windows/apps/design/basics/titlebar-design |
| D-ICO | https://learn.microsoft.com/en-us/windows/apps/design/iconography/segoe-fluent-icons-font |
| D-ACR | https://learn.microsoft.com/en-us/windows/apps/design/style/acrylic |
| F-SHD | https://github.com/microsoft/fluentui/blob/master/packages/tokens/src/utils/shadows.ts (colours in `../alias/lightColor.ts`, `darkColor.ts`) |
| F-ICO | https://github.com/microsoft/fluentui-system-icons |
| IMG-VT | https://support.microsoft.com/en-us/accessibility/media/fluid-dictation-in-voice-typing.png (dark, 1920x1200, 100%, clock reads 11/5/2025) |
| IMG-VA | https://support.microsoft.com/en-us/accessibility/media/voice-access-real-time-feedback.png (light, 1920x1080, 150%, 2022 Insider build) |
| IMG-LC | https://cdn-dynmedia-1.microsoft.com/is/image/microsoftcorp/full-live-caption:VP5-1066x600 (light, 1920x1080 downscaled, 2021; page https://www.microsoft.com/en-us/windows/tips/live-captions) |
| IMG-NC | https://support.microsoft.com/en-us/windows/media/notification-center.png (light, 100%) |
| IMG-NP | https://blogs.windows.com/wp-content/uploads/prod/sites/44/2023/01/NotepadMultipleTabs.png (dark, about 139%, 2023) |
| IMG-QS1 | https://techdows.com/wp-content/uploads/2026/09/Windows-11-Quick-Settings-panel-showing-Live-captions-Energy-saver-and-a-page-sc.jpg (light, about 125%) |
| IMG-QS2 | https://media.askvg.com/articles/images8/New_Scrollable_View_Quick_Settings_Windows_11_Taskbar_System_Tray.png (light, about 104%, 2024) |
| IMG-OSD | https://www.windowslatest.com/wp-content/uploads/2025/06/Volume-hardware-indicators-in-Windows-11.jpg (light, 100%) |

Look at IMG-VT first. It is the single best "real desktop" reference: dark, recent, 100% scale, with taskbar, tray, app window, voice typing panel and flyout.

Local copies for side-by-side comparison (reference only, do not embed), in `/tmp/tmp.w6fdK3qW0J/dl.0TpFNj/img/`: `vt_fluid.png` (IMG-VT), `va_real-time-feedback.png` (IMG-VA), `lc_VP5.png` (IMG-LC, WebP data), `nc.png` (IMG-NC), `np.png` (IMG-NP), `qs_td.jpg` (IMG-QS1), `qs_av.png` (IMG-QS2), `osd1.jpg` (IMG-OSD).

## 0. Why a mockup reads as "off-colour"

- Windows greys are **neutral** (R=G=B: #202020, #2C2C2C, #F3F3F3). Any blue cast comes only from the wallpaper showing through acrylic or Mica. [SRC S-COL]
- The current `_review/full-scan/mockups/live-panel.html` uses blue-greys (#23262d, #2a2d34, #2b2f37, #f3f5f8, #d9dee6) and a flat diagonal gradient desktop (my reading of the file; I do not know it is the exact rejected version).
- Windows accent is #0067C0 (light) and #60CDFF (dark). A brand "electric blue" will not look like Windows.
- In dark mode, accent buttons have **black** text, not white. [SRC]
- CSS hex alpha is `#RRGGBBAA`. XAML is `#AARRGGBB`. All values below are already converted.

## 1. Colours

The full token set is in the CSS block at the end. Every `--wui-*` value there is [SRC S-COL], converted mechanically.

Accent (default "blue"):

| Shade | Hex | Used for |
|---|---|---|
| Light3 | #99EBFF | dark-mode accent text and links (seen in IMG-VT) |
| Light2 | #60CDFF | dark-mode accent fill: toggles, sliders, taskbar pill, tray mic [MS-IMG VT] |
| Base | #0078D4 | selection highlight |
| Dark1 | #0067C0 | light-mode accent fill [3P-IMG QS1, MS-IMG LC/VA] |
| Dark2 | #003E92 | light-mode accent text |
| Dark3 | #001A68 | light-mode accent text, secondary |

Palette names and the other shades: [3P] https://valer100.github.io/winaccent/colors/accent-color-and-shades/ (it lists Light2 as #4CC2FF; the Microsoft screenshot shows #60CDFF, so use #60CDFF). Mapping of fill to shade (light = Dark1, dark = Light2; hover 90% opacity, pressed 80%) is [SRC S-COL].

Borders that give controls their Windows look [SRC S-COL]:
- Light button: 1px `--wui-control-stroke` with a darker **bottom** edge (`--wui-control-stroke-2`).
- Dark button: 1px `--wui-control-stroke` with a lighter **top** edge.
- Accent button (both themes): darker bottom edge.
- Flyout: 1px `--wui-surface-stroke-flyout`. Window: 1px `--wui-surface-stroke` (#75757566).

Button states [SRC S-BTN]: background default / secondary (hover) / tertiary (pressed); pressed text goes to secondary; 83ms colour transition.

## 2. Materials

WinUI acrylic definitions [SRC S-ACR] (tint, tint opacity, luminosity opacity, fallback):

| Brush | Light | Dark |
|---|---|---|
| Default (flyouts, menus) | #FCFCFC, 0.0, 0.85, **#F9F9F9** | #2C2C2C, 0.15, 0.96, **#2C2C2C** |
| Base (larger surfaces) | #F3F3F3, 0.0, 0.90, **#EEEEEE** | #202020, 0.50, 0.96, **#1C1C1C** |

Recipe: 30px Gaussian blur, saturation 1.25, 2% noise [SRC S-ACRH]; layers are blur, exclusion, tint, noise [DOC D-ACR].

CSS approximation [EST]. Luminosity opacity is a blend-mode value, not alpha, so do not paste 0.96 in as alpha.

```css
.acrylic      { backdrop-filter: blur(30px) saturate(125%); }
.light .flyout{ background: rgba(243,243,243,.85); }
.dark  .flyout{ background: rgba(44,44,44,.86); }
.light .taskbar{ background: rgba(243,243,243,.85); border-top: 1px solid rgba(0,0,0,.08); }
.dark  .taskbar{ background: rgba(32,32,32,.86);    border-top: 1px solid rgba(255,255,255,.12); }
```

The taskbar is drawn by the Windows shell, not by these WinUI brushes. Measured: dark over a black wallpaper #1F1F1F with a 1px top line #3E3E3F [MS-IMG VT]; light neutral about #F2F2F2 to #F4F4F4 with top line #C0C0C0 to #C8C8C8 [MS-IMG NC, 3P-IMG QS2].

**Solid fallback (use this for OUR panel, since the real window will not have a live material):**

| | Light | Dark |
|---|---|---|
| Panel background | #F9F9F9 | #2C2C2C |
| Panel border (1px) | rgba(0,0,0,.14) [EST] | rgba(0,0,0,.35) outer, as measured #1D1D1D [MS-IMG VT] |
| Footer / header strip | #EEEEEE | #202020 [EST] |
| Divider | rgba(0,0,0,.06) | #3E3E3E [MS-IMG VT] |

Draw the taskbar and system flyouts with the translucent recipe and our panel solid. That shows the customer honestly what ships, and #2C2C2C / #F9F9F9 are Windows' own fallbacks so it still looks native.

Shadows. Windows elevation values are window/dialog 128, flyout 32, tooltip 16, card 8, control 2, each with a 1px stroke [DOC D-LAY]. Windows publishes no CSS. These are Fluent 2 web tokens [SRC F-SHD], mapped by me [EST]:

| | Light | Dark |
|---|---|---|
| Flyout / panel | `0 0 8px rgba(0,0,0,.12), 0 14px 28px rgba(0,0,0,.14)` | `0 0 8px rgba(0,0,0,.24), 0 14px 28px rgba(0,0,0,.28)` |
| Active window | `0 0 8px rgba(0,0,0,.20), 0 32px 64px rgba(0,0,0,.24)` | `0 0 8px rgba(0,0,0,.40), 0 32px 64px rgba(0,0,0,.48)` |
| Tooltip | `0 0 2px rgba(0,0,0,.12), 0 8px 16px rgba(0,0,0,.14)` | `0 0 2px rgba(0,0,0,.24), 0 8px 16px rgba(0,0,0,.28)` |

Radii [DOC D-GEO]: windows, flyouts, dialogs 8; buttons, tiles, tooltips, slider bars 4; snapped or maximised windows 0.

## 3. Taskbar

[MS-IMG VT unless noted]

- Height **48** including the 1px top line. Full width, flush to the bottom.
- Icons **24x24**. Button slot **44 wide** (also [3P] https://windhawk.net/mods/taskbar-icon-size), highlight plate about **40x40**, radius **4** ([3P] https://github.com/ramensoftware/windows-11-taskbar-styling-guide/blob/main/README.md).
- Running indicator: **6x3** rounded pill, centred under the icon, bottom about 4px above the screen edge. Grey about #72767B (light) [MS-IMG VA]; dark use #9D9D9D [EST].
- Active app: highlight plate plus **16x3** pill in accent (#60CDFF dark, #0067C0 light).
- Hover plate: light `rgba(255,255,255,.55)`, dark `rgba(255,255,255,.06)`; 1px faint top edge. [EST]. Pressed: icon scales to about .85 for 80ms [EST].

Layout, left to right:
1. Far left, 16px in: weather widget (28px sun icon, two 12px lines "71°F" / "Sunny").
2. Centred block, centred on the whole screen: Start (44 slot), **Search pill 220x32, radius 16** (magnifier 16px, "Search" 14px, small highlight chip inside the right end), Task View, then apps, each 44.
3. Right side: tray.

Tray, x positions measured as distance from the right screen edge to each icon centre:

| Item | Centre from right | Size |
|---|---|---|
| Overflow chevron (up) | 275 | 12 wide |
| Notify icon (cloud) | 242 | 16 |
| **Mic in use** (accent-coloured mic outline) | 210 | 16 |
| Another notify icon | 178 | 16 |
| Network | 148 | 16 |
| Volume | 124 | 16 |
| Battery | 98 | 20x12 |
| Clock text, right edge | 20 | |

- Network + volume + battery are **one button** (one shared hover plate, about 84x40, radius 4); icons about 25px apart. Other tray icons sit in 32px slots ([3P] styling guide: MinWidth 32, glyph 16).
- Clock: two right-aligned lines, **12px**, line height about 14 to 16; time "2:30 PM" over date "11/5/2025" (US locale).
- A notification bell (16px) sits right of the clock when there are notifications or Do not disturb, shifting the clock left [MS-IMG NC].
- Far right edge is a few px of "show desktop" strip [EST].
- Mic in use: **accent colour** in both Microsoft screenshots (dark #60CDFF [VT]; light a deeper blue near #003E92 [VA]). Hover tooltip names the app, roughly "Microphone in use by ..." ([3P] wording unverified, https://allthings.how/how-to-find-which-app-or-process-is-using-microphone-location-and-camera-on-your-windows-11-pc/). For the mockup, showing this icon while dictating is the strongest "real Windows" cue.

## 4. System flyouts and the volume indicator

Common to all: **360 wide**, **12px** from the screen's right edge, **12px** above the taskbar [MS-IMG LC: 360 / 12.6 / 11.7; NC: 360]. Radius 8, 1px border, flyout shadow.

### Quick Settings (Win+A), two tile rows + one slider = 360 x 332 [3P-IMG QS1, QS2]
- Tile area: padding **24**; 3 columns of **96x48** tiles, column gap **12**, radius 4; 12px label centred under each tile; row pitch **96**.
- Split tile (Wi-Fi, Bluetooth): two 48px halves with a 1px divider, chevron in the right half.
- Page indicator: two small dots and a triangle at the right edge (scrollable since 24H2).
- 1px divider, then slider section about **72** tall: speaker icon 16px at about 28 from left, track, output-picker button plus chevron at right. A laptop brightness slider adds another row of about 48 [EST].
- Footer **48** tall with a 1px top divider: battery icon + "76%" at left (24 in), Settings gear 16px at right.
- Light colours measured: panel #F2F2F2, tile #FBFBFB (off) / #0067C0 (on, white glyph), disabled tile greyed, footer #EEEEEE, divider #E0E0E0, outer border about #C8C8C8.
- Dark [EST from S-COL]: panel #2C2C2C, tile `rgba(255,255,255,.06)`, on-tile #60CDFF with black glyph, footer `rgba(0,0,0,.14)`, divider `rgba(255,255,255,.08)`.

### Sub-page (for example Accessibility) [MS-IMG LC]
Back arrow + 14px title header (48), rows **48** tall with 16px icon, 14px label, "On/Off" text and a **40x20** toggle; footer 48 with a 12px link.

### Media controls
A separate 360-wide card stacked above Quick Settings, 12 apart. Contents: app name, title, artist, art thumbnail at right, previous / play-pause / next centred. Height about 160. All [EST]; [3P] confirms only that it is a separate card (https://www.techbloat.com/how-to-use-the-universal-media-controls-in-windows-11.html). Omit unless needed.

### Calendar + notifications (click clock) [MS-IMG NC]
Two stacked 360 panels, about 12 apart. Top: "Notifications" 14px header with Do-not-disturb button and "Clear all" button (24 to 32 tall); notification cards radius 4, app icon 16 + name 12px, 48px round avatar, title + body 14px/18. Bottom (calendar collapsed): 48 date header "Tuesday, January 11" with a chevron button, then 48 focus row (minus, "30 mins", plus, "Focus" button). Light panel #F2F2F2, cards #F5F5F5 to #F9F9F9.

### Volume / brightness indicator
- **192 x 48**, radius 8 [3P-IMG OSD].
- Speaker glyph 16px centred about 20 from left; **4px** track about 110 long (starts 42 from left); value "60" 14px centred about 20 from right.
- Default position bottom centre; users can choose top centre or top left (Settings > System > Notifications) [3P] https://www.thewindowsclub.com/change-position-of-on-screen-indicators-in-windows
- Bottom gap above taskbar 12 [EST] (top position measured about 10).
- Light: bg #F9F9F9 (tints with wallpaper, seen #EBF2F8), fill #0067C0, rail #858585. Dark: bg #2C2C2C, fill #60CDFF, rail #9A9A9A.
- Visible about 2 to 3 s after the last change, then slides out [EST].

### Motion
- All taskbar flyouts **slide up to open and down to dismiss** [DOC D-MOT].
- Curves and durations [DOC D-MOT]: entrance `cubic-bezier(0,0,0,1)` at 167, 250 or 333ms; move `cubic-bezier(.55,.55,0,1)`; gentle exit `cubic-bezier(1,0,1,1)` 167ms; fades linear 83ms. Controls: 83 / 167 / 250ms [SRC S-COL].
- Which value each shell flyout uses is not published. [EST]: open `transform 250ms cubic-bezier(0,0,0,1)` from `translateY(calc(100% + 12px))`, clipped at the taskbar's top edge (put flyouts in a layer under the taskbar); close 167ms `cubic-bezier(1,0,1,1)`. Volume indicator: translateY(16px) + fade, same timings.

### Slider [SRC S-SLD]
Row 32 tall; track 4, radius 2; rail `--wui-control-strong-fill`; value fill accent. Thumb: outer circle 18px layout box drawn with -2px margin (about 20 to 22 visible), fill #FFFFFF light / #454545 dark, 1px elevation border; inner accent dot about **10** at rest, **14** hover, **8.5** pressed, 167 to 250ms.

### Buttons and toggles
Button: height 32, padding `5px 11px 6px`, 14px, radius 4 [SRC S-BTN]. Toggle: 40x20 track radius 10, 12px knob (grows to about 14 on hover [EST]); off = transparent track with `--wui-control-strong-fill` border and knob; on = accent track, knob white (light) or black (dark) [SRC S-TGL].

## 5. App windows

- Title bar **32** standard, **48** with search or avatar; app icon 16px at 16 from left; title 12px caption style; inactive windows dim their title bar content [DOC D-TTL].
- Caption buttons **46x32** each, flush top right (pitch 46 [3P-IMG OSD]); glyphs about 10px, 1px lines; hover `--wui-subtle-fill-2`; close hover #C42B1C with white X [EST].
- Window: radius 8, 1px border #75757566, active shadow as in section 2; inactive window uses roughly half the shadow [EST]. Dark border measured #364260 over navy [MS-IMG VT].
- Mica title bar fallback: #F3F3F3 light, #202020 dark [EST that these equal the Mica fallback; values are SolidBackgroundFillColorBase, SRC].

Notepad [MS-IMG NP, scaled to 100%]: tab row **40** (title bar is the tab row), app icon at 16 to 24 from left, tab **32 tall x 240 wide max**, top corners 8, active tab same colour as the menu row, "+" button after tabs; menu row about **34** ("File  Edit  View" 14px, gear at right); status bar about **34** with 12px text "Ln 1, Col 1", "100%", "Windows (CRLF)", "UTF-8" separated by 1px dividers. Text area in Consolas about 14px. Current builds also carry a formatting toolbar ([3P] https://tms-outsource.com/blog/posts/notepad-plus-plus-vs-notepad/), which can be left off. Notepad is the best app to show dictated text landing in.

Browser (Edge-like) [MS-IMG LC, downscaled, +/-4]: tab strip about **40**, tabs about 32 tall x 230 wide with 16px favicon, 12px title and close X; toolbar row about **40** with back, forward, reload, a 32px address field (radius 4 to 8), extensions, avatar, "...". TabView limits: min 100, max 240, min height 32, close button 32x24 [SRC S-TAB].

Control heights: 32 default, 24 compact [SRC S-CMP]; list row 40 default, 32 compact [EST / SRC]; scrollbar 12 wide with a thin 2px idle thumb expanding to 6 to 8 on hover [SRC S-SCR widths, EST behaviour].

## 6. Type and icons

Ramp [DOC D-TYP] (size/line height, weight):

| Style | Size | Weight |
|---|---|---|
| Caption | 12/16 | 400 |
| Body | 14/20 | 400 |
| Body strong | 14/20 | 600 |
| Body large | 18/24 | 400 (strong 600) |
| Subtitle | 20/28 | 600 |
| Title | 28/36 | 600 |
| Title large | 40/52 | 600 |

Rules: minimum 12 regular or 14 semibold; sentence case; no bold (700) or italic in UI.

```css
--font-text:    "Segoe UI Variable Text", "Segoe UI Variable", "Segoe UI", Selawik, "Noto Sans", system-ui, sans-serif;
--font-display: "Segoe UI Variable Display", "Segoe UI Variable", "Segoe UI", Selawik, "Noto Sans", system-ui, sans-serif;
--font-mono:    "Cascadia Mono", Consolas, "DejaVu Sans Mono", monospace;
```
Selawik is Microsoft's open, metric-compatible Segoe UI substitute (https://github.com/Microsoft/Selawik) [DOC D-TYP]. Do not embed Segoe font files [EST on licence terms]. If the customer views on Windows, the real fonts are used.

Segoe Fluent Icons code points [DOC D-ICO]. **The font exists only on Windows, so draw these as inline SVG**:

| Meaning | Code | | Meaning | Code |
|---|---|---|---|---|
| Microphone | E720 | | ChevronUp | E70E |
| MicOn | EC71 | | ChevronDown | E70D |
| MicrophoneListening | F12E | | ChevronLeft / Right | E76B / E76C |
| MicOff | EC54 (MicOff2 F781) | | ChromeClose | E8BB |
| Stop | E71A | | ChromeMinimize / Maximize / Restore | E921 / E922 / E923 |
| Pause / Play | E769 / E768 | | Settings | E713 |
| Volume / Wifi | E767 / E701 | | Search / Copy / FontSize | E721 / E8C8 / E8E9 |

SVG equivalents: Fluent UI System Icons (F-ICO, MIT). Raw file pattern: `https://raw.githubusercontent.com/microsoft/fluentui-system-icons/main/assets/<Name>/SVG/ic_fluent_<name>_<size>_<regular|filled>.svg`. Ready to paste (set `fill="currentColor"`):

```html
<!-- mic 20 regular -->
<svg width="20" height="20" viewBox="0 0 20 20" fill="currentColor"><path d="M10 13C11.6569 13 13 11.6568 13 9.99998V5C13 3.34315 11.6569 2 10 2C8.34315 2 7 3.34315 7 5V9.99998C7 11.6568 8.34315 13 10 13ZM10 12C8.89543 12 8 11.1046 8 9.99998V5C8 3.89543 8.89543 3 10 3C11.1046 3 12 3.89543 12 5V9.99998C12 11.1046 11.1046 12 10 12ZM5 9.49998C5.27614 9.49998 5.5 9.72384 5.5 9.99998C5.5 12.4853 7.51472 14.5 10 14.5C12.4853 14.5 14.5 12.4853 14.5 9.99998C14.5 9.72384 14.7239 9.49998 15 9.49998C15.2761 9.49998 15.5 9.72384 15.5 9.99998C15.5 12.869 13.3033 15.2249 10.5 15.4776V17.5C10.5 17.7761 10.2761 18 10 18C9.72386 18 9.5 17.7761 9.5 17.5V15.4776C6.69675 15.2249 4.5 12.869 4.5 9.99998C4.5 9.72384 4.72386 9.49998 5 9.49998Z"/></svg>
<!-- mic 20 filled -->
<svg width="20" height="20" viewBox="0 0 20 20" fill="currentColor"><path d="M5.5 9.99998C5.5 9.72384 5.27614 9.49998 5 9.49998C4.72386 9.49998 4.5 9.72384 4.5 9.99998C4.5 12.869 6.69675 15.2249 9.5 15.4776V17.5C9.5 17.7761 9.72386 18 10 18C10.2761 18 10.5 17.7761 10.5 17.5V15.4776C13.3033 15.2249 15.5 12.869 15.5 9.99998C15.5 9.72384 15.2761 9.49998 15 9.49998C14.7239 9.49998 14.5 9.72384 14.5 9.99998C14.5 12.4853 12.4853 14.5 10 14.5C7.51472 14.5 5.5 12.4853 5.5 9.99998ZM13 10.0007C12.9996 11.6573 11.6566 13 10 13C8.34315 13 7 11.6568 7 9.99998V5C7 3.34315 8.34315 2 10 2C11.6569 2 13 3.34315 13 5V10.0007Z"/></svg>
<!-- mic off 20 regular -->
<svg width="20" height="20" viewBox="0 0 20 20" fill="currentColor"><path d="M12 5V9.87866L12.8984 10.777C12.9647 10.5292 13 10.2687 13 9.99998V5C13 3.34315 11.6569 2 10 2C8.38301 2 7.06481 3.2793 7.00232 4.88098L8 5.87866V5C8 3.89543 8.89543 3 10 3C11.1046 3 12 3.89543 12 5ZM7 7.70712L2.14645 2.85357C1.95118 2.65831 1.95118 2.34172 2.14645 2.14646C2.34171 1.9512 2.65829 1.9512 2.85355 2.14646L17.8536 17.1465C18.0488 17.3417 18.0488 17.6583 17.8536 17.8536C17.6583 18.0488 17.3417 18.0488 17.1464 17.8536L13.5195 14.2266C12.6858 14.9216 11.6434 15.3745 10.5 15.4776V17.5C10.5 17.7761 10.2761 18 10 18C9.72386 18 9.5 17.7761 9.5 17.5V15.4776C6.69675 15.2249 4.5 12.869 4.5 9.99998C4.5 9.72384 4.72386 9.49998 5 9.49998C5.27614 9.49998 5.5 9.72384 5.5 9.99998C5.5 12.4853 7.51472 14.5 10 14.5C11.0625 14.5 12.039 14.1318 12.8088 13.5159L11.7382 12.4454C11.2478 12.7946 10.6479 13 10 13C8.34315 13 7 11.6568 7 9.99998V7.70712ZM11.016 11.7231L8 8.70712V9.99998C8 11.1046 8.89543 12 10 12C10.3709 12 10.7182 11.899 11.016 11.7231ZM14.803 12.6817L14.0614 11.9401C14.3426 11.3527 14.5 10.6947 14.5 9.99998C14.5 9.72384 14.7239 9.49998 15 9.49998C15.2761 9.49998 15.5 9.72384 15.5 9.99998C15.5 10.9737 15.247 11.8883 14.803 12.6817Z"/></svg>
<!-- stop 20 filled -->
<svg width="20" height="20" viewBox="0 0 20 20" fill="currentColor"><path d="M4.5 3C3.67157 3 3 3.67157 3 4.5V15.5C3 16.3284 3.67157 17 4.5 17H15.5C16.3284 17 17 16.3284 17 15.5V4.5C17 3.67157 16.3284 3 15.5 3H4.5Z"/></svg>
<!-- pause 20 filled -->
<svg width="20" height="20" viewBox="0 0 20 20" fill="currentColor"><path d="M5 2C3.89543 2 3 2.89543 3 4V16C3 17.1046 3.89543 18 5 18H7C8.10457 18 9 17.1046 9 16V4C9 2.89543 8.10457 2 7 2H5ZM13 2C11.8954 2 11 2.89543 11 4V16C11 17.1046 11.8954 18 13 18H15C16.1046 18 17 17.1046 17 16V4C17 2.89543 16.1046 2 15 2H13Z"/></svg>
<!-- chevron up / down / right 16 -->
<svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor"><path d="M3.14645 10.3536C3.34171 10.5488 3.65829 10.5488 3.85355 10.3536L8 6.20711L12.1464 10.3536C12.3417 10.5488 12.6583 10.5488 12.8536 10.3536C13.0488 10.1583 13.0488 9.84171 12.8536 9.64645L8.35355 5.14645C8.15829 4.95118 7.84171 4.95118 7.64645 5.14645L3.14645 9.64645C2.95118 9.84171 2.95118 10.1583 3.14645 10.3536Z"/></svg>
<svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor"><path d="M3.14645 5.64645C3.34171 5.45118 3.65829 5.45118 3.85355 5.64645L8 9.79289L12.1464 5.64645C12.3417 5.45118 12.6583 5.45118 12.8536 5.64645C13.0488 5.84171 13.0488 6.15829 12.8536 6.35355L8.35355 10.8536C8.15829 11.0488 7.84171 11.0488 7.64645 10.8536L3.14645 6.35355C2.95118 6.15829 2.95118 5.84171 3.14645 5.64645Z"/></svg>
<svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor"><path d="M5.64645 3.14645C5.45118 3.34171 5.45118 3.65829 5.64645 3.85355L9.79289 8L5.64645 12.1464C5.45118 12.3417 5.45118 12.6583 5.64645 12.8536C5.84171 13.0488 6.15829 13.0488 6.35355 12.8536L10.8536 8.35355C11.0488 8.15829 11.0488 7.84171 10.8536 7.64645L6.35355 3.14645C6.15829 2.95118 5.84171 2.95118 5.64645 3.14645Z"/></svg>
<!-- close (dismiss) 16 -->
<svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor"><path d="M2.58859 2.71569L2.64645 2.64645C2.82001 2.47288 3.08944 2.4536 3.28431 2.58859L3.35355 2.64645L8 7.293L12.6464 2.64645C12.8417 2.45118 13.1583 2.45118 13.3536 2.64645C13.5488 2.84171 13.5488 3.15829 13.3536 3.35355L8.707 8L13.3536 12.6464C13.5271 12.82 13.5464 13.0894 13.4114 13.2843L13.3536 13.3536C13.18 13.5271 12.9106 13.5464 12.7157 13.4114L12.6464 13.3536L8 8.707L3.35355 13.3536C3.15829 13.5488 2.84171 13.5488 2.64645 13.3536C2.45118 13.1583 2.45118 12.8417 2.64645 12.6464L7.293 8L2.64645 3.35355C2.47288 3.17999 2.4536 2.91056 2.58859 2.71569L2.64645 2.64645L2.58859 2.71569Z"/></svg>
```
For settings, speaker (`speaker_2_20_regular`), wifi (`WiFi%201/.../ic_fluent_wifi_1_20_regular`), battery (`battery_9_20_regular`) and copy, use the F-ICO files via the URL pattern.

## 7. Windows' own speech surfaces

### Voice typing (Win+H), the closest analogue [MS-IMG VT, dark]
- Floating, draggable panel **160 x 102**, radius 8, acrylic (neutral #2C2C2C; reads olive over yellow wallpaper).
- Top **32** drag header, 1px line, then a 70 body with three controls on one row, vertically centred:
  - Settings: 32x32, radius 4, left inset 12. Shown accent-filled (#60CDFF, dark glyph) while its menu is open.
  - Mic: **50px circle** in the exact middle, subtle fill `rgba(255,255,255,.05)`, glyph light blue about 24px.
  - Help "?": 32 slot at right, white glyph.
- In the screenshot it sits centred horizontally with its bottom 90px above the taskbar (it is user-movable, so not a fixed default).
- Settings menu: **278** wide, radius 8, bg #2D2D2D, opens upward. Rows **40**: 16px icon at 14 in, 14px white label at 42 in, toggle or chevron at right. Descriptions 12px #A9A9A9, line height 16. Dividers #3E3E3E. Links #99EBFF. Items: Voice typing launcher, Fluid dictation, Automatic punctuation, Filter profanity, Select default microphone, Give feedback.
- States: shows "Listening..." text; wait for it before speaking; say "Stop listening" to stop (https://support.microsoft.com/en-us/accessibility/windows/use-voice-typing-to-talk-instead-of-type-on-your-pc) [DOC]. An older Windows 10 style picture on the same page (dictation-toolbar-png.png) is **out of date**; do not copy it.
- 2026: the **touch keyboard's** dictation overlay was replaced by an animated mic key ([3P] https://windowsforum.com/news/windows-11-voice-typing-shifts-to-in-keyboard-indicator-kb5072043.394441/). I found nothing announcing a redesigned Win+H panel; that is one search, not proof.

### Voice access [MS-IMG VA, light; DOC https://support.microsoft.com/en-us/accessibility/windows/voice-access/get-started-with-voice-access]
- Full-width bar **docked to the top**, **40** tall, 1px bottom line (#BBC0C3), bg light neutral/Mica (seen #EAF2F7 over blue wallpaper). It reserves screen space.
- Left: **32x32** mic button, radius 4, about 6 in. Then 14px status or live transcript at 52 from left.
- Centre: 14px **semibold** feedback ("Opening..." or a hint). Right: gear and "?" 16px, about 35 apart, 20 from edge.
- States: **Listening** = button filled accent #0067C0, white mic, "Listening..."; **Sleep** = same button without highlight; **Mic off** = white button with 1px border and slashed mic, text "Microphone off", centre "Press the mic button to activate voice access."; **Working** = your words at left, command status centre.

### Live captions (Win+Ctrl+L) [MS-IMG LC, light, downscaled; DOC https://support.microsoft.com/en-us/accessibility/windows/use-live-captions-to-better-understand-audio]
- Positions: **Above screen** (default per [3P] https://www.elevenforum.com/t/change-live-captions-bar-position-and-size-on-screen-in-windows-11.4721/), **Below screen**, **Overlaid on screen** (movable, resizable). Docked modes reserve their strip.
- Docked bar about **92** tall for two lines: caption text about **22px / 32px** (+/-2), near-black on #F6FAFD-like background (follows light/dark; user-styleable), in a centred column about **680** wide, left-aligned within it; about 14 padding above and below.
- Right side: slightly darker column (#E0EDF6 seen) with gear and X, about 48 apart, near the top.
- Text scrolls up as new lines arrive; idle message is "ready to caption" style wording; mic input is off by default.

### What this suggests for our panel [my inference]
- Native idiom = 8px radius flyout, 32px drag header, one round or square mic button that is **accent-filled only while listening**, plain 14px status word, live transcript in 14px body or 18px body large (let the wheel or a size control step 14 / 18 / 22).
- Signal state in three places at once: panel mic button, status word, and the accent tray mic.
- A taskbar-integrated version must be shown as a flyout anchored above the tray or a window above the taskbar (12px gap). Windows 11 gives ordinary apps no way to add custom UI inside the taskbar itself [EST, general platform knowledge; confirm before promising it].

## Desktop background
Do not copy Microsoft's Bloom wallpaper file. Draw a bloom-like set of soft ribbons over these measured colours:
- Light [MS-IMG VA]: base `radial-gradient(120% 90% at 50% 0%, #ABC8DE, #86AECA 70%)`, ribbons #3DAFFE, #369FFE, #1B89FE, #3673C5, shadows #042BA7.
- Dark [MS-IMG VT]: base `radial-gradient(90% 70% at 50% 25%, #00204E, #000210 65%, #000000)`, ribbons #1954E2, #3F2592, #7F49BB, #008245, #217E77, #808D35.

## Ready-to-paste CSS
`--wui-*` = exact WinUI resources [SRC S-COL]. The rest follows the tags above.

```css
:root {
  --font-text: "Segoe UI Variable Text","Segoe UI Variable","Segoe UI",Selawik,"Noto Sans",system-ui,sans-serif;
  --radius-control: 4px; --radius-overlay: 8px;
  --taskbar-h: 48px; --taskbar-slot: 44px; --taskbar-icon: 24px;
  --flyout-w: 360px; --flyout-gap: 12px;
  --dur-fade: 83ms; --dur-fast: 167ms; --dur-normal: 250ms;
  --ease-enter: cubic-bezier(0,0,0,1); --ease-move: cubic-bezier(.55,.55,0,1); --ease-exit: cubic-bezier(1,0,1,1);
}
:root, [data-theme="light"] {
  color-scheme: light;
  --wui-bg-base: #F3F3F3;
  --wui-bg-secondary: #EEEEEE;
  --wui-bg-tertiary: #F9F9F9;
  --wui-bg-quarternary: #FFFFFF;
  --wui-layer: #FFFFFF80;
  --wui-layer-alt: #FFFFFF;
  --wui-layer-on-acrylic: #FFFFFF40;
  --wui-smoke: #0000004D;
  --wui-card: #FFFFFFB3;
  --wui-card-2: #F6F6F680;
  --wui-card-stroke: #0000000F;
  --wui-control-fill: #FFFFFFB3;
  --wui-control-fill-2: #F9F9F980;
  --wui-control-fill-3: #F9F9F94D;
  --wui-control-fill-disabled: #F9F9F94D;
  --wui-control-fill-input: #FFFFFF;
  --wui-control-solid: #FFFFFF;
  --wui-control-strong-fill: #00000072;
  --wui-control-stroke: #0000000F;
  --wui-control-stroke-2: #00000029;
  --wui-on-accent-stroke: #FFFFFF14;
  --wui-on-accent-stroke-2: #00000066;
  --wui-control-strong-stroke: #00000072;
  --wui-surface-stroke: #75757566;
  --wui-surface-stroke-flyout: #0000000F;
  --wui-divider: #0000000F;
  --wui-text: #000000E4;
  --wui-text-2: #0000009E;
  --wui-text-3: #00000072;
  --wui-text-disabled: #0000005C;
  --wui-on-accent: #FFFFFF;
  --wui-on-accent-2: #FFFFFFB3;
  --wui-accent-disabled: #00000037;
  --wui-subtle-fill: #FFFFFF00;
  --wui-subtle-fill-2: #00000009;
  --wui-subtle-fill-3: #00000006;
  --wui-critical: #C42B1C;
  --wui-caution: #9D5D00;
  --wui-success: #0F7B0F;
  --wui-neutral: #00000072;
  --wui-critical-bg: #FDE7E9;
  --wui-caution-bg: #FFF4CE;
  --wui-success-bg: #DFF6DD;
  --wui-neutral-bg: #00000006;
  --wui-focus-outer: #000000E4;
  --wui-focus-inner: #FFFFFFB3;
  /* accent */
  --accent: #0067C0; --accent-hover: rgba(0,103,192,.9); --accent-pressed: rgba(0,103,192,.8); --accent-text: #003E92;
  /* shell surfaces (measured / estimated) */
  --flyout-bg: rgba(243,243,243,.85); --flyout-bg-solid: #F9F9F9;
  --taskbar-bg: rgba(243,243,243,.85); --taskbar-bg-solid: #F3F3F3; --taskbar-line: rgba(0,0,0,.08);
  --taskbar-hover: rgba(255,255,255,.55); --taskbar-running: #72767B; --tray-mic: #003E92;
  --shadow-flyout: 0 0 8px rgba(0,0,0,.12), 0 14px 28px rgba(0,0,0,.14);
  --shadow-window: 0 0 8px rgba(0,0,0,.20), 0 32px 64px rgba(0,0,0,.24);
}
[data-theme="dark"] {
  color-scheme: dark;
  --wui-bg-base: #202020;
  --wui-bg-secondary: #1C1C1C;
  --wui-bg-tertiary: #282828;
  --wui-bg-quarternary: #2C2C2C;
  --wui-layer: #3A3A3A4C;
  --wui-layer-alt: #FFFFFF0D;
  --wui-layer-on-acrylic: #FFFFFF09;
  --wui-smoke: #0000004D;
  --wui-card: #FFFFFF0D;
  --wui-card-2: #FFFFFF08;
  --wui-card-stroke: #00000019;
  --wui-control-fill: #FFFFFF0F;
  --wui-control-fill-2: #FFFFFF15;
  --wui-control-fill-3: #FFFFFF08;
  --wui-control-fill-disabled: #FFFFFF0B;
  --wui-control-fill-input: #1E1E1EB3;
  --wui-control-solid: #454545;
  --wui-control-strong-fill: #FFFFFF8B;
  --wui-control-stroke: #FFFFFF12;
  --wui-control-stroke-2: #FFFFFF18;
  --wui-on-accent-stroke: #FFFFFF14;
  --wui-on-accent-stroke-2: #00000023;
  --wui-control-strong-stroke: #FFFFFF8B;
  --wui-surface-stroke: #75757566;
  --wui-surface-stroke-flyout: #00000033;
  --wui-divider: #FFFFFF15;
  --wui-text: #FFFFFF;
  --wui-text-2: #FFFFFFC5;
  --wui-text-3: #FFFFFF87;
  --wui-text-disabled: #FFFFFF5D;
  --wui-on-accent: #000000;
  --wui-on-accent-2: #00000080;
  --wui-accent-disabled: #FFFFFF28;
  --wui-subtle-fill: #FFFFFF00;
  --wui-subtle-fill-2: #FFFFFF0F;
  --wui-subtle-fill-3: #FFFFFF0A;
  --wui-critical: #FF99A4;
  --wui-caution: #FCE100;
  --wui-success: #6CCB5F;
  --wui-neutral: #FFFFFF8B;
  --wui-critical-bg: #442726;
  --wui-caution-bg: #433519;
  --wui-success-bg: #393D1B;
  --wui-neutral-bg: #FFFFFF08;
  --wui-focus-outer: #FFFFFF;
  --wui-focus-inner: #000000B3;
  /* accent */
  --accent: #60CDFF; --accent-hover: rgba(96,205,255,.9); --accent-pressed: rgba(96,205,255,.8); --accent-text: #99EBFF;
  /* shell surfaces (measured / estimated) */
  --flyout-bg: rgba(44,44,44,.86); --flyout-bg-solid: #2C2C2C;
  --taskbar-bg: rgba(32,32,32,.86); --taskbar-bg-solid: #1F1F1F; --taskbar-line: rgba(255,255,255,.12);
  --taskbar-hover: rgba(255,255,255,.06); --taskbar-running: #9D9D9D; --tray-mic: #60CDFF;
  --shadow-flyout: 0 0 8px rgba(0,0,0,.24), 0 14px 28px rgba(0,0,0,.28);
  --shadow-window: 0 0 8px rgba(0,0,0,.40), 0 32px 64px rgba(0,0,0,.48);
}
.acrylic { backdrop-filter: blur(30px) saturate(125%); -webkit-backdrop-filter: blur(30px) saturate(125%); }
body { font: 400 14px/20px var(--font-text); color: var(--wui-text); }
```
