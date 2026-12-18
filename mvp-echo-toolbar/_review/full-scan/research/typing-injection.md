# Typing injection research (2026-12-16)

Bottom line: use koffi to call user32!SendInput with KEYEVENTF_UNICODE from the main process. No native build, MIT, no bundled helper exe. Expect UIPI blocks on elevated windows and UNKNOWN behavior for some apps.

## 1. Win32 mechanism
- SendInput inserts events serially; events are not interleaved with user input. It "does not reset the keyboard's current state", so keys held at call time (our hotkey modifiers) can corrupt the events. Check GetAsyncKeyState first. [MS SendInput](https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-sendinput)
- Return value = events inserted. Zero means blocked, and UIPI failure is NOT distinguishable from the return value or GetLastError. [MS SendInput](https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-sendinput)
- Surrogate pairs: the MS page notes surrogate macros apply to touch keyboard input; emoji need two UTF-16 units sent as two KEYEVENTF_UNICODE events. Exact per-app handling: UNKNOWN (not verified).
- Per-character vs batch, rate limits, dropped input: no documented limit found. UNKNOWN; test empirically.
- Virtual-key SendKeys: layout-dependent and needs modifier handling; KEYEVENTF_UNICODE avoids layout mapping. Rationale from MS docs not fetched; treat as my reasoning.
- Backspace correction, Ctrl+Z in target app, IME/TSF composition: UNKNOWN (no source fetched). Synthetic input during an IME composition may be captured by the IME; unverified.
- Modifiers held: while Ctrl+Alt+Shift is down, Unicode events may still be combined with held Ctrl and trigger shortcuts. Mitigation (my reasoning): wait for modifier release (poll GetAsyncKeyState) or send KEYUP for Ctrl/Alt/Shift before typing. Verify in test.

## 2. UIPI
- "Applications are permitted to inject input only into applications that are at an equal or lesser integrity level." [MS SendInput](https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-sendinput)
- Non-admin app cannot type into elevated windows (Windows Terminal/cmd run as admin, elevated Office). Secure desktop/UAC/password fields: not covered by fetched sources; treat as blocked (UNKNOWN for specifics).
- Detection: GetForegroundWindow + OpenProcess + GetTokenInformation(TokenIntegrityLevel) on the foreground process. Not fetched; standard Win32 API, verify before shipping.

## 3. Node options
| Option | Pros | Cons / status |
|---|---|---|
| koffi (MIT) | No native build; prebuilt binaries for win32-x64; Node 16+ [koffi](https://koffi.dev/) | Electron 43 / Node 24 ABI not stated; no Windows example in docs; test. |
| @nut-tree/nut-js | Full API, Unicode typing | Source says "free to use... build from sources"; prebuilt packages are paid subscription with token [nut.js](https://github.com/nut-tree/nut.js). Avoid. |
| robotjs | Mature | "work in progress" README; prebuilt Node-API prebuilds for win32 x64 exist; Electron-specific issues not listed; last release date not shown [robotjs](https://github.com/octalmage/robotjs). Native rebuild for Electron likely needed. |
| Bundled helper exe (C#/Rust/AHK) | Isolated, no FFI | Extra signed-less binary = AV/SmartScreen risk; more to ship. |
| PowerShell SendKeys | No deps | Virtual-key based, slow spawn, AV heuristics on powershell -enc. Not recommended. |

Recommendation: koffi + SendInput(KEYEVENTF_UNICODE). Install size: UNKNOWN (not fetched).
AV/SmartScreen: any key injection looks like keylogger/RAT behavior to heuristics; unsigned portable exe raises SmartScreen warnings. Mitigation: no obfuscation, document it, sign when possible. Not sourced.

## 4. UX best practice (mostly my reasoning, unverified)
- Type only committed (stable) words; keep tentative text in the UI, never in the target.
- Prefer append-only; avoid backspace correction (undo-hostile, and fails in apps that ignore BS).
- Trailing space: append one space after each committed chunk, not before the first.
- Pause/resume hotkey and a visible indicator in the toolbar.
- On focus change: detect foreground HWND change and stop typing until user resumes.
- Clipboard-paste fallback (Ctrl+V) for apps where Unicode typing fails: WhisperKey does SendInput Unicode with clipboard fallback [WhisperKey search result, see section 5]. Clipboard restore needed; Ctrl+V is a terminal problem (Ctrl+Shift+V in Windows Terminal).

## 5. How others do it
- WhisperWriter (Python): types into active window by default (pynput); pastes above clipboard_threshold and restores clipboard [WhisperWriter](https://github.com/TomFrankly/whisper-writer).
- whisper-dictate: sends text to focused program, clipboard path with Shift+Insert [whisper-dictate](https://github.com/dhensen/whisper-dictate), [PR 54](https://github.com/dancwilliams/whisper-dictate/pull/54).
- WhisperKey (Windows): SendInput Unicode, clipboard paste fallback [WhisperKey](https://github.com/YoshwanPathipati/whisperkey).
- linux-whisper / Linux tools: ydotool; clipboard preferred because ydotool sends one keystroke per character [linux-whisper](https://github.com/arniesaha/linux-whisper).
- Windows Voice Typing (Win+H), Dragon, Talon, Buzz: UNKNOWN (not fetched; Buzz Talon not found in search).

## 6. Our app: plug-in point
- app/main/live-ipc.js: `update` handler (registered line ~254, `live:update`) receives `{active, committed, tentative, seq}`. The committed string is the stable text. Inject the delta of `committed` (new suffix vs last sent) here, in main process, after stitch commit.
- Renderer: app/renderer/app/live/stitch.ts and use-live-transcribe.ts produce committed text; live-session.ts holds state.
- Track last-sent length per session; reset on `active=false`.
