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
