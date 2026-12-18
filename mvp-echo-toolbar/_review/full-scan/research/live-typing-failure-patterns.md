# Live typing on real Windows: failure patterns for SendInput + KEYEVENTF_UNICODE (2026-12-18)

Scope: why "cmd shows nothing, Notepad breaks" on the maintainer's PC. Research only, nothing run on Windows.
Tags: **V** = I opened the page/source (URL given; for GitHub issues this proves the report exists, the cause is the reporter's claim). **R** = secondary (search-result summary, not opened). **A** = my inference from the code or sources. **UNKNOWN** = not verified.

Bottom line: the FFI layer looks correct (A), so the failure is almost certainly in one of three layers: (1) our own session control aborts or toggles the session, (2) the receiving control mishandles VK_PACKET / Backspace bursts (Win11 Notepad and Windows Terminal have fresh public reports), (3) injection is blocked or never runs and we cannot see it (no success logging, UIPI is silent). Today's logs cannot tell these apart, so the first change is logging (section d), the second is the 1-minute probe (section c).

## (a) Failure-pattern table

| # | Failure pattern | Symptom | Evidence | Confirm with | Fix pattern |
|---|---|---|---|---|---|
| 1 | Hotkey auto-repeat: `RegisterHotKey` without `MOD_NOREPEAT`; a held Ctrl+Alt+X yields repeated hotkey callbacks. Our debounce is 500 ms, Windows default repeat delay is ~250-1000 ms. Second callback hits `liveTyper.abort('hotkey')` because `start()` sets state to `listening` synchronously, before the modifier wait finishes | Tray says active, then nothing; marker (if drawn) erased or left | V Chromium's Windows hotkey code passes only MOD_SHIFT/CONTROL/ALT, no NOREPEAT: https://raw.githubusercontent.com/chromium/chromium/main/ui/gfx/win/singleton_hwnd_hot_key_observer.cc and .../global_accelerator_listener_win.cc. V MS says NOREPEAT exists to stop auto-repeat yielding multiple notifications: https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-registerhotkey. A: code at main-simple.js:1250-1271, live-typer.js:233-241 | Log line `Global live ... detected` twice within ~1 s, or `Live typing: aborted (hotkey)` right after start | Ignore a hotkey while the hotkey's own key is still down (GetAsyncKeyState), or add a `starting` state in `live-typer.start()` that `abort('hotkey')` ignores; raise debounce past repeat delay |
| 2 | Self-detected "user input": the poll treats any key in 1..254 not in the baseline as the user pressing a key. Whether our own injected VK_PACKET (0xE7) / Backspace ever shows as down in `GetAsyncKeyState` is **UNKNOWN**. AHK docs say logical state includes simulated keys, so injected keys do change the state this API reports | Session pauses itself (`aborted (key)`), marker left on screen (live-typer.js:122-129 deliberately does not erase after a `key` abort) | V AHK: logical state is "what the OS believes", physical differs only when hooks are installed: https://www.autohotkey.com/docs/v2/lib/GetKeyState.htm and A_TimeIdlePhysical ignores artificial input only with a hook: https://www.autohotkey.com/docs/v2/Variables.htm. V MS: GetAsyncKeyState has no injected filter: https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-getasynckeystate. V only LLKHF_INJECTED (hook) identifies injected events: https://learn.microsoft.com/en-us/windows/win32/api/winuser/ns-winuser-kbdllhookstruct | Log which VK triggered the abort (not logged today, live-typer.js:209). Probe script prints keys down right after sending | Log the VK; ignore 0xE7 and 0xE5; longer term a WH_KEYBOARD_LL hook testing LLKHF_INJECTED is the documented-correct way (see Q4 below) |
| 3 | Win11 Notepad (RichEditD2DPT) garbles injected Unicode / Backspace bursts: letters collapse into the last character, packets become spaces, partial deletes | "Notepad breaks": repeated characters, wrong deletes, marker residue | V(report) https://github.com/Garnet-Owl/nemo-voice-typing/issues/4 (Notepad 11.2607.14.0, delay up to 30 ms did not help, VK events failed the same, clipboard paste clean 3/3, Backspace "not dropped"). V(report) https://github.com/JohnJohn4/dictatem/issues/278 (typed replacement = Backspaces + Unicode: "loLook cccc...", pacing did not fix). V(report, conflicting) https://github.com/ReimagineMedias/unflub/issues/190 (raw packets arrived intact on 2026-12-02 with Notepad 11.2609.11.0; cause "unconfirmed"). The marker redraw is 4 Backspaces + 4 packets at 5 Hz, exactly the pattern in #278 | Probe script phase B (type, Backspace x4, type) in Notepad; compare `-Mode paste` | Do not animate/erase in Notepad: static marker or none, append-only typing, paste fallback for class `RichEditD2DPT` (needs GetGUIThreadInfo focus-control class, we only read the top-level class) |
| 4 | Windows Terminal (XAML input site) mishandles injected packets; also high code points (>0x7FFF) were corrupted until WT 1.14/1.15 | Garbled or missing text in WT-hosted cmd/PowerShell | V https://github.com/microsoft/terminal/issues/12977 (maintainer: WT clamped code point to 0x7fff, fixed in PR #13667, v1.14.228; conhost "COOKED_READ_DATA" cause, "will take a while to fix"). V(report) nemo #4 above lists Windows Terminal `*InputSite*` classes affected on Nov 2026 builds while cmd (legacy) worked. Braille marker U+2840-28FF is below 0x7FFF so not hit by the old clamp (A) | Probe in WT vs legacy conhost (Win+R `conhost.exe cmd`) | Paste fallback for `CASCADIA_HOSTING_WINDOW_CLASS`; keep ASCII marker |
| 5 | Legacy conhost: packets arrive as WM_KEYDOWN(VK_PACKET) then WM_CHAR; conhost drops the keydown (no scan code) but consumes the WM_CHAR | Should work; old reports say DOS-window *apps* (e.g. `edit`) ignore packets | V conhost source: key path skips only `!IsCharacterMessage` messages with scancode 0; WM_CHAR goes on to `SynthesizeKeyEvent` with `UnicodeChar = wParam` (windowio.cpp, https://raw.githubusercontent.com/microsoft/terminal/main/src/interactivity/win32/windowio.cpp, read via summary so verify at the cited function `HandleKeyEvent`). V old thread, no answer: https://microsoft.public.vb.general.discussion.narkive.com/pnMIBOBA/sendinput-and-unicode. UNKNOWN whether any Win11 build regressed this | Probe in `conhost.exe` window | None needed if probe passes |
| 6 | Console fonts: raster font cannot draw braille | Marker shows boxes, text fine | A (we already pick ASCII for `ConsoleWindowClass`, marker.js:388-391). Note on Win11 "cmd" is usually inside WT (class `CASCADIA_HOSTING_WINDOW_CLASS`) so `auto` picks braille there | `Live typing` start log should print the class and mode | Choose ASCII for WT too, or no marker in terminals |
| 7 | UIPI: elevated target (cmd "as administrator") | **Exactly "nothing appears"** with no error | V MS: SendInput "is subject to UIPI", failure indistinguishable via return value or GetLastError: https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-sendinput. V MS: GetAsyncKeyState returns 0 when UIPI blocks access, so our modifier wait and key detection are blind too: https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-getasynckeystate. A: our elevation check `OpenProcessToken(TOKEN_QUERY)` on an elevated process from a normal one likely fails, giving `elevated: null` and no notice (platform-win32.js:99-103; UNKNOWN, not verified) | Log `foreground` elevation + title bar says "Administrator:". Probe prints accepted count | If `sent` is 0 treat as blocked and notify (already done) but also log it; compare integrity levels with `GetTokenInformation(TokenIntegrityLevel)`; Wispr and Voicebox document "run as admin to type into admin windows": https://docs.wisprflow.ai/articles/6478598909-using-flow-with-linux-wsl-and-terminal-applications, https://docs.voicebox.sh/overview/dictation |
| 8 | Target not the window we think: our own window took foreground, or snapshot taken after the 3 s modifier wait | Typing goes nowhere, or `focus` abort | V Electron: `showInactive()` "doesn't focus"; `focusable:false` maps to non-activatable: https://github.com/electron/electron/blob/main/docs/api/browser-window.md. V(report) `alwaysOnTop` + `showInactive` quirks on Windows: https://github.com/electron/electron/issues/25388 (z-order, closed with `setAlwaysOnTop(true,'screen-saver')`), https://github.com/electron/electron/issues/2355 (2015, ShowInactive stole focus). Our popup sets `alwaysOnTop:true` in the constructor and calls `showInactive()` (main-simple.js:755, 1015) | Log `GetForegroundWindow` class at hotkey time, at start, and 500 ms after the popup shows | `focusable:false` on popup; snapshot foreground inside the hotkey callback |
| 9 | Dropped characters at speed (receiver cannot keep up) | Missing letters, esp. after script transitions | R OpenLess PR #1137 fixed with 1 ms gap per char: https://github.com/Open-Less/openless/pull/1137. V(report) counter-evidence in Notepad (nemo #4: 8-30 ms did not help) | Probe `-DelayMs 0` vs `-DelayMs 5` | Per-char pacing is cheap insurance, not a Notepad fix |
| 10 | ANSI target window or text service that does not unpack VK_PACKET | `?????` | V(report) https://dev.to/mskazemi/sendinput-said-success-the-app-got-a-row-of-question-marks-1ca7 | Probe in that app | Clipboard paste |
| 11 | Surrogate pairs sent as two packets; receivers must buffer the high half | Emoji lost | V(report) https://github.com/crossterm-rs/crossterm/issues/1072, https://github.com/anomalyco/rune/issues/1199 | Not relevant to the braille/BMP marker | Already two units per char; low priority |
| 12 | Held modifiers combine with injected keys | Ctrl+char shortcuts fire, or packets ignore Ctrl | V MS: SendInput "does not reset the keyboard's current state... keys already pressed might interfere": https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-sendinput. V AHK releases Ctrl/Alt first, re-presses after, and warns of stuck modifiers if the timeout is wrong: https://www.autohotkey.com/docs/v2/lib/A_HotkeyModifierTimeout.htm | `modifier-timeout` log | We wait for physical release (up to 3 s) and never inject key-ups: that is the safe choice, keep it |
| 13 | FFI layer wrong (struct size/arrays/koffi in Electron 43) | `SendInput` returns 0 with GetLastError 87 | V koffi official docs show the same call shape: plain JS array of INPUT objects as `INPUT *`, `koffi.sizeof(INPUT)` as cbSize, `unsigned int __stdcall SendInput(...)`: https://koffi.dev/composites. V changelog: JS arrays/TypedArrays as pointer args since 1.3.0, GetLastError protected from V8 since 2.6.10, Electron compat fixes 2.5.18: https://koffi.dev/changelog. V MS: wrong cbSize makes the call fail: SendInput page. A: our flat layout computes to 40 bytes with offsets 0/8/10/12/16/24/32 = correct x64 INPUT. UNKNOWN: koffi 3.5.1 on Electron 43 / Node 24 (not documented) | A log line at first use: `koffi.sizeof(INPUT)`, first SendInput return, GetLastError | Use `koffi.sizeof`, assert 40, log once |

## Answers to the numbered questions (short)

**Q1 per target.** Legacy conhost: packets become WM_CHAR and are consumed (row 5, V source); no scan code or key-up pairing needed beyond what we send. Windows Terminal: works for BMP on current builds per maintainer thread (row 4) but Nov-2026 community reports show WT and Win11 Notepad input sites misbehaving (row 3-4). Classic Notepad (Edit control): UNKNOWN, no report found. Chrome/Edge: reported fine (nemo #4 lists Edge fine; the dev.to author found Chrome fine, V(report)). Electron apps: UNKNOWN. Elevated: blocked, silent (row 7). Paired key-up flags: MS says KEYEVENTF_UNICODE can only combine with KEYEVENTF_KEYUP, wVk must be 0, we do both (V https://learn.microsoft.com/en-us/windows/win32/api/winuser/ns-winuser-keybdinput). Scan codes: not needed for packets (scan = the character). Delay: contested (row 9).

**Q2 koffi.** Plain JS array of objects works for a `T *` input param (V koffi.dev/composites example + changelog 1.3.0). Docs do not state an explicit array-of-struct rule on /pointers (V: the page is silent), so rely on the official SendInput example. `koffi.as` is for `void *`, not needed. Union: official example uses `koffi.union`; our flat padded struct is equivalent (A). Return = UINT events inserted; 0 = blocked; UIPI indistinguishable (V MS). `koffi.errno()` is POSIX errno (V koffi.dev/misc says nothing about Windows); for Win32 declare `kernel32 GetLastError` and call it immediately (A; V changelog says koffi protects the value from V8 since 2.6.10). Pitfall in our code: `koffi.struct('INPUT', ...)` runs before the `.func` declarations (platform-win32.js:52-71), so if any `.func` throws, the retry throws "duplicate type" and hides the real error (A).

**Q3 focus.** `RegisterHotKey` posts WM_HOTKEY to the registered window and does not change foreground (V MS RegisterHotKey page; Electron uses it through Chromium's `SingletonHwndHotKeyObserver`, V source above). So the hotkey itself does not steal focus; our own windows can. Pattern used by shipping tools: snapshot foreground at hotkey time and keep overlays non-activating. Voicebox: "Focus is snapshotted at chord-start", `SetForegroundWindow + AttachThreadInput` only to re-focus (V https://docs.voicebox.sh/overview/dictation). Overlays: `WS_EX_NOACTIVATE|WS_EX_TOOLWINDOW` (R https://github.com/chirag3003/dictation/issues/53, https://github.com/fastrepl/anarlog/pull/8234). Wispr Flow: paste, not typing, in cmd/WT/PowerShell (V https://docs.wisprflow.ai/articles/6478598909-using-flow-with-linux-wsl-and-terminal-applications). Superwhisper: paste default, "simulate keypresses" option (R). whisper-writer fork: SendInput Unicode (R https://github.com/schwarzmeewolf/offline-dictation-windows); original whisper-writer: pynput typing, paste above a threshold (R, from repo doc typing-injection.md). Talon, nerd-dictation (Linux only), Windows Voice Typing internals: UNKNOWN, not researched. "Avoid typing into ourselves": none of the sources describes more than non-activating windows plus the foreground snapshot (A).

**Q4 key state.** `GetAsyncKeyState` has no injected-vs-physical distinction (V MS page above; AHK says physical needs hooks). Only a `WH_KEYBOARD_LL` hook sees `LLKHF_INJECTED` (V MS KBDLLHOOKSTRUCT). AHK itself uses hooks for physical detection (V). Polling 1..254 is sound only if (a) our own injections are excluded by time window (we do, 40 ms) and (b) injected VK_PACKET never lingers as "down" (UNKNOWN, row 2). The documented pattern that works is the hook. Cost: koffi callback + `SetWindowsHookExW` from the Electron main thread needs the main thread to pump messages (Electron does) but is UNVERIFIED for koffi 3.5.1; treat as phase 2 after the VK logging shows whether polling is actually the problem.

**Q5 modifiers.** Published solutions: wait for physical release (AHK `KeyWait`), or release then re-press with a timeout and accept stuck-key risk (V AHK A_HotkeyModifierTimeout). Our "wait up to 3 s, else refuse" is the safe one. Injecting key-ups for held physical modifiers can leave them logically stuck if the user already let go (V AHK). `MOD_NOREPEAT` is not used by Electron's registration (V), which is why row 1 matters.

**Q6 marker + Backspace.** At a cooked-read prompt Backspace edits the line (normal), but conhost's cooked read has had Backspace bugs on wrapped lines (R https://github.com/microsoft/terminal/issues/17554). PSReadLine behaviour with rapid BS: UNKNOWN. Other tools avoid it: all of Wispr, Voicebox, Superwhisper use paste; typing-injection.md already recommends append-only. In Win11 Notepad the pattern fails in two independent repos (row 3). Recommendation: no erase-and-redraw animation in terminals and Notepad; show progress in our own popup instead.

## (b) Ranked most likely causes of "cmd shows nothing, Notepad breaks"

1. **The receiver-side layer (rows 3, 4, 7), weighted by target.** Notepad breaking matches three independent 2026 reports for Win11 Notepad with exactly Backspace+packet bursts (V(report), rows 3). "cmd shows nothing" is explained by either an elevated cmd (UIPI, silent, row 7) or Windows Terminal hosting cmd (row 4). Confidence: medium for Notepad (reports are consistent but one conflicts), low-medium for cmd. Distinguish with the probe in (c): if the probe types fine in cmd and misbehaves in Notepad, it is #1 for Notepad and #2 below for cmd.
2. **Our session control ends or toggles the session (rows 1, 2).** Explains "activates" then nothing in any window, and a half-erased or left-behind marker in Notepad (live-typer.js:122-129 leaves it after a `key` abort). Evidence is code-reading plus V facts (no NOREPEAT, debounce 500 ms, state set early); not yet seen in a real log. Confidence: medium, and cheapest to check: it is one log line.
3. **Injection silently not happening (rows 7, 8, 13).** Elevated cmd, wrong foreground, or an FFI failure reported only as a toast. Today a successful send is not logged at all (injector.js only logs failures), so we cannot distinguish "sent and ignored" from "never sent". Confidence: low-medium; the same logging fix settles it.

## (c) 1-minute standalone probe

Run from a separate normal (non-admin) Windows PowerShell window, then click the target within 5 s. Run once per target (cmd via Win+R `conhost.exe cmd`, Windows Terminal, classic and new Notepad if both exist), once per mode. Do not press Enter in cmd.

Save as `sendinput-probe.ps1`; run `powershell -ExecutionPolicy Bypass -File .\sendinput-probe.ps1` then also `-Mode vk`, `-Mode paste`, `-DelayMs 5`, `-Batch`.

```powershell
param([ValidateSet('unicode','vk','paste')][string]$Mode='unicode',[int]$DelayMs=0,[int]$Wait=5,[switch]$Batch)
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public static class W {
  [StructLayout(LayoutKind.Sequential)] public struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Sequential)] public struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Explicit)] public struct U { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }
  [StructLayout(LayoutKind.Sequential)] public struct INPUT { public uint type; public U u; }
  [DllImport("user32.dll", SetLastError=true)] static extern uint SendInput(uint n, INPUT[] i, int cb);
  [DllImport("user32.dll")] static extern short GetAsyncKeyState(int vk);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetClassNameW(IntPtr h, StringBuilder sb, int max);
  [DllImport("user32.dll")] static extern short VkKeyScan(char c);
  [DllImport("user32.dll")] static extern uint MapVirtualKey(uint code, uint type);
  public static int Total, Accepted, LastErr;
  public static int Size() { return Marshal.SizeOf(typeof(INPUT)); }
  static INPUT K(ushort vk, ushort scan, uint fl) { INPUT i = new INPUT(); i.type = 1; i.u.ki.wVk = vk; i.u.ki.wScan = scan; i.u.ki.dwFlags = fl; return i; }
  static void Go(List<INPUT> l) {
    if (l.Count == 0) return;
    uint n = SendInput((uint)l.Count, l.ToArray(), Size());
    LastErr = Marshal.GetLastWin32Error(); Total += l.Count; Accepted += (int)n;
  }
  public static void Uni(string s, int delay, bool batch) {
    List<INPUT> all = new List<INPUT>();
    foreach (char c in s) {
      List<INPUT> p = new List<INPUT>(); p.Add(K(0, c, 4)); p.Add(K(0, c, 6));
      if (batch) all.AddRange(p); else { Go(p); if (delay > 0) System.Threading.Thread.Sleep(delay); }
    }
    if (batch) Go(all);
  }
  public static void Vk(string s, int delay) {
    foreach (char c in s) {
      short r = VkKeyScan(c); if (r == -1) continue;
      ushort vk = (ushort)(r & 0xFF); bool sh = ((r >> 8) & 1) != 0; ushort sc = (ushort)MapVirtualKey(vk, 0);
      List<INPUT> p = new List<INPUT>();
      if (sh) p.Add(K(0x10, 0x2A, 0));
      p.Add(K(vk, sc, 0)); p.Add(K(vk, sc, 2));
      if (sh) p.Add(K(0x10, 0x2A, 2));
      Go(p); if (delay > 0) System.Threading.Thread.Sleep(delay);
    }
  }
  public static void Bs(int n, int delay) {
    for (int k = 0; k < n; k++) { List<INPUT> p = new List<INPUT>(); p.Add(K(8, 0, 0)); p.Add(K(8, 0, 2)); Go(p); if (delay > 0) System.Threading.Thread.Sleep(delay); }
  }
  public static void CtrlV() { List<INPUT> p = new List<INPUT>(); p.Add(K(0x11,0,0)); p.Add(K(0x56,0,0)); p.Add(K(0x56,0,2)); p.Add(K(0x11,0,2)); Go(p); }
  public static string Fg() { IntPtr h = GetForegroundWindow(); uint pid; GetWindowThreadProcessId(h, out pid); StringBuilder sb = new StringBuilder(256); GetClassNameW(h, sb, 256); return sb.ToString() + " pid=" + pid; }
  public static string Down() { StringBuilder sb = new StringBuilder(); for (int v = 1; v <= 254; v++) if ((GetAsyncKeyState(v) & 0x8000) != 0) sb.Append("0x" + v.ToString("X2") + " "); return sb.ToString(); }
}
'@
Write-Host ("INPUT size = {0} (40 on 64-bit PowerShell; 28 means a 32-bit shell)" -f [W]::Size())
Write-Host "Mode=$Mode DelayMs=$DelayMs Batch=$Batch. Click the TARGET window now; typing starts in $Wait s."
Start-Sleep -Seconds $Wait
Write-Host ("foreground at start: " + [W]::Fg() + " | keys down: [" + [W]::Down() + "]")
$o = [string][char]0x00F6; $b = [string][char]0x283F
if ($Mode -eq 'paste') { Set-Clipboard -Value ("ABC w" + $o + "rld " + $b + $b + " 123 "); [W]::CtrlV() }
elseif ($Mode -eq 'vk') { [W]::Vk("ABC world 123 ", $DelayMs) }
else { [W]::Uni(("ABC w" + $o + "rld " + $b + $b + " 123 "), $DelayMs, $Batch) }
Write-Host ("keys down right after phase A (expect empty; 0xE7 here would break our key detector): [" + [W]::Down() + "]")
Start-Sleep -Milliseconds 300
# phase B: what our marker does: type 4 chars, erase with 4 Backspaces, then a word
if ($Mode -eq 'vk') { [W]::Vk("XXXX", $DelayMs) } else { [W]::Uni("XXXX", $DelayMs, $Batch) }
[W]::Bs(4, $DelayMs)
if ($Mode -eq 'vk') { [W]::Vk("OK", $DelayMs) } else { [W]::Uni("OK", $DelayMs, $Batch) }
Start-Sleep -Milliseconds 300
Write-Host ("keys down after phase B: [" + [W]::Down() + "]")
Write-Host ("SendInput accepted {0}/{1}, last Win32 error {2}, foreground at end: {3}" -f [W]::Accepted, [W]::Total, [W]::LastErr, [W]::Fg())
Write-Host "EXPECTED in the target (unicode/paste): ABC w$($o)rld $b$b 123 OK   (vk mode: ABC world 123 OK)"
```

Reading the result (A, my interpretation):
- Accepted 0/N, error 0: target is elevated (UIPI). Close the elevated window or run the probe elevated.
- Accepted N/N but nothing appears in cmd/WT, and `-Mode vk` or `-Mode paste` works: that receiver drops VK_PACKET. Our fix = VK/scan-code path for ASCII or paste for that class.
- Everything works in cmd/WT/Notepad: the failure is in our layers (rows 1, 2, 8, 13). Next step is the logging in (d), not more research.
- Phase A fine but phase B garbled in Notepad only: matches rows 3; stop erase-and-redraw there.
- "keys down right after phase A" lists 0xE7 (or 0xE5): row 2 confirmed; our poll flags our own packets.

## (d) Concrete code changes that follow

Logging first (cheap, decides everything above):
1. `app/main/inject/platform-win32.js:61` add `kernel32.func('uint32_t GetLastError()')`; in `send()` (:75-85) return `lastError` and the first-use `koffi.sizeof('INPUT')`; at `load()` (:52) assert the size is 40 and log it once. Also call `inputLayout().size` -> `koffi.sizeof(INPUT)` at :80 (cbSize). Wrap `koffi.struct` so a failed second `load()` cannot report "duplicate type" (:52-71).
2. `app/main/inject/injector.js:55-64` log successes too: `inject: unicode sent N/M` with foreground class (lengths only, never text). Today only failures log, so "sent and ignored" is indistinguishable from "never sent".
3. `app/main/live-type/live-typer.js:208-209` put the offending VK list in the abort log (`aborted (key 0x..)`); at :250 log `snap.className`, `snap.processName`, `snap.elevated`, and the resolved `mode`.
4. `app/main/main-simple.js:1250-1260` log `GetForegroundWindow` class at the moment the hotkey fires (before any of our code runs) and again 500 ms after `popupWindow.showInactive()` (:1015) to prove or clear row 8.

Behaviour fixes (do after logs/probe confirm):
5. `live-typer.js:237` add a `starting` state (or ignore `abort('hotkey')` until the modifier wait at :242 resolves) and make `main-simple.js:1256-1257` ignore a hotkey callback while the hotkey's own key is still down (row 1). Raise the debounce at `main-simple.js:1271` or replace it with "key released" logic.
6. `live-typer.js:206-212`: exclude 0xE7 (VK_PACKET) and 0xE5 from `real` until row 2 is settled; phase 2: `WH_KEYBOARD_LL` hook checking `LLKHF_INJECTED` instead of polling.
7. `live-typer.js:215-219` and `marker.js:388-391`: no erase-and-redraw animation for Notepad/Windows Terminal classes (add `CASCADIA_HOSTING_WINDOW_CLASS` to the ASCII/none set; add focus-control class via `GetGUIThreadInfo` to `foreground()` at `platform-win32.js:128-138` so `RichEditD2DPT` can be recognised). Prefer showing "listening" in our own popup instead of in the target.
8. `injector.js:48-65`: per-class fallback to paste (`sendCtrlV` at `platform-win32.js:118`; Ctrl+Shift+V is a different terminal convention, WT/cmd accept Ctrl+V per Wispr R). Optional 1 ms pacing per character in `send()` (row 9, R).
9. `main-simple.js:749-756`: `focusable:false` on the popup (V Electron docs; note it implies `skipTaskbar:true` on Windows) and do not rely on `alwaysOnTop` in the constructor (row 8, V(report)). Snapshot the foreground inside the hotkey callback and pass it to `liveTyper.start(snap)` instead of reading it after the modifier wait (`live-typer.js:250`).
10. `platform-win32.js:99-103`: elevation detection is likely unreliable from a normal process (A); add `GetTokenInformation(TokenIntegrityLevel)` or treat `sent === 0` as "probably elevated" in the notice text.

## Sources opened (V)

SendInput, KEYBDINPUT, GetAsyncKeyState, KBDLLHOOKSTRUCT, RegisterHotKey (learn.microsoft.com, URLs above); koffi docs https://koffi.dev/composites, /pointers, /misc, /changelog; Electron docs via Context7 (/electron/electron); Chromium hotkey sources (URLs above); microsoft/terminal windowio.cpp and issue #12977; GitHub issues nemo-voice-typing #4, dictatem #278, unflub #190, dictator #20, rune #1199, desktop-touch-mcp PR #891, Electron #25388; AHK docs (GetKeyState, Variables, A_HotkeyModifierTimeout); Wispr Flow and Voicebox docs; dev.to SendInput article.
Not opened (R): OpenLess PR #1137, microsoft/terminal #17554, crossterm #1072 (details via search summary), chirag3003/dictation #53, anarlog PR #8234, whisper-writer fork README, Superwhisper claim.
