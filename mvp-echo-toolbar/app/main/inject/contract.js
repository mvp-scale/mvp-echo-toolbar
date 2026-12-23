/**
 * SHARED CONTRACT for live typing (3.2.4). Written by the captain; lanes I and M both build to it.
 * Lane I (app/main/inject/) implements it. Lane M (app/main/live-type/) consumes it.
 * Everything is async and never throws across this boundary: failures are `{ok:false, code, error}`.
 * Dictated text must never be logged (lengths only).
 *
 * ── PLATFORM (OS-specific, thin; Windows = koffi user32, Linux/macOS = stubs that throw
 *    Error('live typing is not supported on <platform> yet') from every method) ─────────────
 * createPlatform({ platform = process.platform, loadKoffi = () => require('koffi') }) -> Platform
 *   Platform = {
 *     name: 'win32' | 'linux' | 'darwin',
 *     sendUnicode(str)      // KEYEVENTF_UNICODE down+up per UTF-16 unit (surrogate pairs = 2 units), chunked
 *                           // (<= 64 events per SendInput call). -> {sent: <events accepted>, expected}
 *     sendBackspace(n)      // VK_BACK down+up x n, chunked. -> {sent, expected}
 *     sendCtrlV()           // Ctrl down, V down, V up, Ctrl up. -> {sent, expected}
 *     sendKeyUp(vks)        // key-up only, used to release stuck modifiers. -> {sent, expected}
 *     keysDown()            // -> number[]  every VK for which GetAsyncKeyState has the high bit set (1..254,
 *                           //    includes mouse buttons 1,2,4,5,6)
 *     foreground()          // -> ForegroundInfo
 *   }
 *   ForegroundInfo = { hwnd: string (hex string, stable id for "same window"), pid: number, processName: string
 *                      (lowercase exe, e.g. windowsterminal.exe), processPath: string (full path, for the icon; never
 *                      logged), className: string
 *                      (ConsoleWindowClass = legacy conhost, CASCADIA_HOSTING_WINDOW_CLASS = Windows Terminal),
 *                      elevated: boolean | null (null = could not tell) }
 *
 * ── INJECTOR (policy on top of Platform) ───────────────────────────────────────────────────
 * createInjector({ platform, clipboard, sleep, now, log, options }) -> Injector
 *   clipboard = { writeText(s), readText() }   (Electron's, or a fake)
 *   options   = { modifierTimeoutMs = 3000, modifierPollMs = 20, mode = 'unicode'|'paste'|'clipboard' (default 'unicode') }
 *   Injector = {
 *     foreground()                       // -> ForegroundInfo (pass-through)
 *     waitModifiersReleased({timeoutMs}) // polls keysDown() until none of Ctrl(0x11,0xA2,0xA3) Alt(0x12,0xA4,0xA5)
 *                                        // Shift(0x10,0xA0,0xA1) Win(0x5B,0x5C) is down. -> {ok:true, waitedMs}
 *                                        // | {ok:false, code:'modifier-timeout'}. On timeout it does NOT inject.
 *     typeText(text)                     // NEVER sends while a modifier is down (re-checks keysDown() first; on a held
 *                                        // modifier -> {ok:false, code:'modifier-held'}). Method per options.mode with
 *                                        // fallback unicode -> paste -> clipboard-only, reported honestly:
 *                                        // -> {ok:true, method:'unicode'|'paste'|'clipboard', sent}
 *                                        // | {ok:false, code:'blocked'|'modifier-held'|'unsupported'|..., error}
 *                                        // 'clipboard' method = text left on the clipboard, nothing typed (ok:true, typed:false).
 *                                        // sendUnicode accepting 0 events = blocked (UIPI) -> try fallback, never silent.
 *     backspace(n)                       // same modifier rule. -> {ok, sent}
 *     keysDown()                         // pass-through
 *     elevationNotice(info)              // -> true exactly once per process when info.elevated === true (caller shows the notice)
 *   }
 * fakeInjector({ foreground?: ForegroundInfo, platform? }) -> Injector & {
 *     stream: Array<{op:'text'|'bs'|'paste', text?:string, n?:number}>,   // recorded key stream
 *     buffer(): string,        // what a text field would hold: applies text, and each Backspace removes one UTF-16 *code point*
 *                              //   (the marker chars are all BMP, so 1 BS = 1 marker char)
 *     setForeground(info), pressKeys(vks), releaseKeys(vks), failNext(code), advance? }
 *
 * ── LIVE TYPER (Lane M) ────────────────────────────────────────────────────────────────────
 * createLiveTyper({ injector, settings: () => ({markerMode:'auto'|'braille'|'ascii', enabled:boolean}),
 *                   sleep, setTimer, clearTimer, now, log, notify(msg) }) -> LiveTyper
 *   LiveTyper = {
 *     async start()                  // hotkey pressed -> session begins: wait modifiers released, snapshot foreground
 *                                    //   + keysDown baseline, then draw marker. Never injects while a modifier is held.
 *     async onUpdate({active, committed, tentative, seq})   // from live-ipc `update`; types the NEW committed suffix only
 *     async abort(reason)            // reasons: 'key'|'click'|'focus'|'hotkey'|'error'|'stop'; erases the marker (exactly
 *                                    //   BS x4) only if the foreground is unchanged
 *     async stop()                   // clean end: erase marker, no text lost
 *     state()                        // 'idle'|'listening'|'paused'
 *   }
 *   Marker: braille frames = 4-char sliding window over U+2840 U+2844 U+2846 U+2847 U+28C7 U+28E7 U+28F7 U+28FF U+28F7
 *   U+28E7 U+28C7 U+2847 U+2846 U+2844 U+2840; ASCII = 4-char dot level over ' .:!|'. 500 ms redraw floor.
 *   3.2.5: the marker is OFF by default (markerMode 'off', policy 'none' everywhere); see live-type/marker.js.
 *   Platform also has clipboardSequence() -> number (GetClipboardSequenceNumber); ForegroundInfo also has focusClassName
 *   (class of the focus control in the foreground thread, '' when unknown). Injector also has beginSession({mode:'type'|'paste'})
 *   / endSession() / restoreClipboardNow(); typeText(text, {marker, paced}).
 *   The marker is ALWAYS the last characters typed: erase (BS x4) before each new frame and before words.
 */
const VK = Object.freeze({
  BACK: 0x08, SHIFT: 0x10, CONTROL: 0x11, MENU: 0x12, LSHIFT: 0xA0, RSHIFT: 0xA1, LCONTROL: 0xA2, RCONTROL: 0xA3,
  LMENU: 0xA4, RMENU: 0xA5, LWIN: 0x5B, RWIN: 0x5C, V: 0x56, PACKET: 0xE7, PROCESSKEY: 0xE5,
});
const MODIFIER_VKS = Object.freeze([
  VK.SHIFT, VK.CONTROL, VK.MENU, VK.LSHIFT, VK.RSHIFT, VK.LCONTROL, VK.RCONTROL, VK.LMENU, VK.RMENU, VK.LWIN, VK.RWIN,
]);
const MARKER_LENGTH = 4;
/** Marker redraw floor: at most 2 redraws per second (3.2.5; was 200 ms). */
const FRAME_INTERVAL_MS = 500;

module.exports = { VK, MODIFIER_VKS, MARKER_LENGTH, FRAME_INTERVAL_MS };
