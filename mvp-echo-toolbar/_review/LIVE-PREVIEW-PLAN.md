# Live preview window: plan

_2026-12-22 · design only, no code written · paths relative to `mvp-echo-toolbar/` · Electron 43.4.0_

**Shape.** The live text moves out of the tray popup into its own small window: text only, always on top, never takes
focus. Main holds the truth (phase, text, place, size) in two pure modules; the window draws what main last told it
and reports pointer gestures. Start and stop show and hide it; they never move it. The popup keeps its Settings.

**Evidence.** I read the live path in main, both renderers, the preload, `atomic-json.js`, Electron issue 56379 and
OpenWhispr PR 3058. MM3 runs are cited where used; the rest is my own reading. Context7 was unavailable.

## 1. Behaviour

`=` no change. `n/a` cannot happen, with the reason. **Se** is not a resting state: the window hides at once. **P** = the
preview page died (window destroyed, main keeps phase and text, one rebuild per session). **C** = the capture page died.

| Event | Hidden | Listening | Live | Stopped, text | Stopped, empty (Se) | Closed by x mid-session | Window error | Page crash |
|---|---|---|---|---|---|---|---|---|
| **start** (first `active:true`) | → Listening: shown without focus at the remembered place | n/a: a press while a session exists is always a stop (`live-control.js`) | n/a: same | → Listening in place: text cleared, no hide, no move | as Hidden | n/a mid-session; the x is forgotten at the next start | one new build attempt, else stays (logged) | P: rebuilt → Listening. C: press dropped or rebuilds capture (existing) |
| **partial** | n/a: no session; see late update | → Live; settled words, grey tail | text replaced; follows the end unless scrolled up | see late update | as Hidden | kept in main; window stays hidden, never re-created | kept in main; no rebuild until next start | P: kept in main, rebuilt page loads all of it. C: none can arrive |
| **stop** (press, then `active:false`) | = | dot off; no words → Se | dot off at the press; final text replaces → Stopped. A failed stop keeps settled words, drops grey | = | as Hidden | → Hidden | ends in main; nothing shown | P: applied in main; rebuilt page shows stopped text. C: n/a |
| **late update** | blank `active:false` (refused start): ignored | n/a: it is a partial | after the stop press: text only, no dot; over 5 s late it counts as a start until its own end report | blank `active:false`: ignored, text stays | as Hidden | tracked in main only | tracked in main only | P: only the current snapshot is ever sent, so "live" cannot land after a stop. C: none |
| **x** | n/a: not visible | hidden for this session; mic, typing, clipboard go on | same | → Hidden, text dropped | n/a: not visible | n/a: not visible | n/a: not visible | n/a: no page |
| **tray click** | popup toggles as today; preview = | same; popup takes focus, so typing holds words (existing own-window rule) | same | same; preview = | as Hidden | same; does not bring the preview back | same | same |
| **setting off** | =; later sessions show nothing | hidden now; session goes on; back on shows it with all text | same | hidden now | as Hidden | = | = | P: not rebuilt. C: = |
| **display change** | =; fitted at next show | re-fitted to the screen holding most of the saved rectangle; saved place untouched; a drag in progress ends unsaved | same | same | as Hidden | =; fitted at next show | = | P: fitted when rebuilt |
| **sleep / resume** | = | re-fit and re-assert the level; session ends or continues as the capture page reports | same | re-fit, text stays | as Hidden | = | = | = |
| **quit** | updates refused (existing `isQuitting`); nothing to save, bounds were written at the last drag end | same | same | same | same | same | same | same; no rebuild |
| **second instance** | as today (health check, popup toggles); preview = | same; focus note as tray click | same | same | as Hidden | same | same | same |
| **dictation** (Ctrl+Alt+Z) | =; dictation never shows the preview | refused by the capture page (existing `busyLive`) | same | text stays until x or next live start | as Hidden | = | = | = |

Rules behind the table, all in the pure state module:
- Phases: `idle`, `live`, `finishing` (stop pressed, final report pending), `stopped`. Listening is `live` with no words.
- Visible is derived, never commanded: `enabled && windowOk && !dismissed && (live or finishing, or stopped with words)`.
- The red dot shows only in `live`. A blank `active:false` never erases text. `finishing` uses live-control's own
  5 s rule (`FINISHING_MS`), so the two never disagree about what counts as a new session.

## 2. Structure

Main owns phase, text, enabled, dismissed, saved place, shown bounds, cached size and all gesture arithmetic. The
page owns scroll position, the "follow the end" flag, hover and pointer capture; it never computes bounds.

| File | One job |
|---|---|
| `app/main/live-preview-state.js` (new, pure) | `step(state, event, now)` and `view(state)`; events: update, stopRequested, sessionLost, dismiss, setEnabled, windowFailed |
| `app/main/preview-bounds.js` (new, pure, pattern of `popup-size.js`) | `home(workArea)`, `sanitize(record)`, `fit(saved, workArea)` (never changes `saved`), `applyGesture(start, edge, dx, dy)`, minimum 200 x 56 |
| `app/main/live-preview-window.js` (new, Electron glue, deps injected) | Build, show, hide, destroy the window; send snapshots; run gestures; load and save bounds; handle its own crash |
| `app/preload/preview-preload.js` (new) | Four methods only: get state, on state, gesture, close. Removes only its own listener |
| `app/renderer/preview.html`, `app/renderer/app/preview-main.tsx`, `PreviewApp.tsx` (new) | Text, dot, x on hover, eight resize handles, auto-scroll |
| `app/renderer/app/preview-follow.ts` (new, pure) | "Is the view at the end?" (8 px), so auto-scroll waits when scrolled up |
| `app/main/live-ipc.js` (edit) | `update()` does state first, awaits nothing, then calls `preview.update(v)`; `reset()` calls `preview.sessionLost()` |
| `app/main/main-simple.js` (edit) | Wiring only: create the module, display and resume events, config hook, remove popup live code |
| `SettingsPanel.tsx`, `app/preload/preload.js` (edit) | "Reset position" beside the existing switch; its channel on the allowlist; `onLivePartial` removed |
| `PopupApp.tsx`, `live/live-api.ts` (edit); `LiveTranscript.tsx` (delete) | The popup stops hosting live text |

Reused as they are: `lockNavigation`, `forwardConsole`, `watchResponsiveness`, `waitForWindowReady` with
`DEADLINES.POPUP_READY_MS`, `writeJsonAtomic` / `readJsonWithBackup`, `switches.js`, the `isQuitting` guard, the
`setLiveActive` hooks (live-control's `false` also sends `stopRequested`), `validateUpdate`.

Window: `frame:false`, `resizable:false` (we size it; no native border), `focusable:false`, `skipTaskbar`, shown with
`showInactive()`, level `'screen-saver'` re-asserted at each start, not transparent, sandboxed, default throttling.

Gestures: the page sends `start(edge)`, `move`, `end` with no coordinates. Main reads `screen.getCursorScreenPoint()`
and calls `setBounds` with its cached width and height, never `getBounds()` (issue 55245). At `end` it fits the
result to that screen, saves it at once, and that is the only place the saved record changes. A gesture left open is
ended at the next start, hide, display change or crash. Only the preview's own `webContents` may send these.

Bugs fixed here because they belong here (MM3-0024 on today's code: gate fail, consensus WEAK):
- Stuck live (stop during window creation): no await in `update()`; the window is sent the current snapshot only.
  MM3 was unsure (0.40); I confirmed it by reading: nothing after `await ensurePopup()` re-checks the session.
- Stale live after a capture crash: `reset()` now ends the preview session (MM3: popup is not told, 0.17).
- Final text discarded; blank until next publish after a rebuild: main keeps the text (MM3: it does not today,
  0.28); the page pulls it on load. The new preload removes only its own listener (MM3: today's removes all, 0.07).
- Partials shown with the setting off; a partial re-creating a closed window: visibility is derived (rule above).
- `liveActive` now follows every live session, also with the setting off, so `captureHoldsAudio` stays correct.
  The popup's blur handler and its crash handler stop reading or writing it.

## 3. The one Windows risk

A press on a window that cannot take focus must reach the page, on first show and after every hide and show. If it
does not, drag, resize and x are all dead. Sources: issue 56379 (open; needs `focusable:false` together with
`backgroundThrottling:false`; cured by a 1 px resize) and PR 3058 (merged; says `showInactive()` after `hide()`
leaves Chromium's input child hidden, so the top-level window eats the press; reproduced on Electron 43.8). The PR
does not mention throttling, so we do both: keep throttling at its default, and resize by 1 px and back after every show.
`resizable:false` removing the dead border is my inference, not a documented fact.

Cheaper than a spike: a fallback already in the build. New switch `previewNoFocus` in `switches.js`
(`--no-preview-no-focus`, `MVP_NO_PREVIEW_NO_FOCUS`). Off = an ordinary focusable window with the same gestures.
Cost of the fallback: a click on the preview takes focus and typing waits (held, up to 2000 characters) until you
click back into your app.

Owner's check on the PC, Notepad focused, live running:
1. Words arrive in Notepad and in the preview; Notepad's caret keeps blinking.
2. Drag the preview by its text: it moves, and words keep arriving in Notepad during the drag.
3. Resize from all four edges and one corner: it follows, with no dead strip at the border.
4. Start and stop 10 times: it never moves or changes size. Then x, start, drag, 10 times: every drag works.
5. At 150% scaling, drag 20 times: the size in the debug log (numbers only) does not grow.
6. Mouse wheel over the preview scrolls its text while Notepad keeps focus.
7. Two screens, if available: turn off the one holding it (it comes across), turn it on (it goes back).

If 2 to 4 fail: repeat with `--no-preview-no-focus`; if that passes, it ships as the default. If 4 still fails, the
window is destroyed instead of hidden (one constant; a short delay on show).

## 4. Work packages

| # | Files owned | Tests written first | Done when |
|---|---|---|---|
| 1 | `app/main/live-preview-state.js`, `app/main/preview-bounds.js` | new `test/live-preview-state.test.js` (one case per table cell), `test/preview-bounds.test.js` (fit never changes saved; off-screen, oversize, tiny, NaN; each edge; minimum size) | Both green; nothing imports the modules yet |
| 2 | `app/renderer/preview.html`, `preview-main.tsx`, `PreviewApp.tsx`, `preview-follow.ts`, `app/preload/preview-preload.js`, `vite.config.ts` | new `test/preview-app.test.mjs` (placeholder, grey tail, dot only when live, x, text press sends `start('')`, handle sends its edge, scrollbar press sends nothing), `test/preview-follow.test.mjs` | `npm run build` emits `dist/renderer/preview.html`; typecheck clean |
| 3 | `app/main/live-preview-window.js`, `app/main/live-ipc.js`, `app/main/main-simple.js`, `app/main/switches.js`, `_review/full-scan/switches.md`, `app/preload/preload.js`, `components/SettingsPanel.tsx` | new `test/live-preview-window.test.js` (fakes: stop during build shows stopped, no hide between sessions, cached size, save at drag end, crash then one rebuild, foreign sender refused, reset), new `test/preview-reset.test.mjs` (the Settings button asks `live-preview:reset-bounds`); update `live-ipc.test.js` (237-285), `main-ports.test.js:108-126`, `live-shortcut.test.js:393-425`, `switches.test.mjs`, `ipc-contract.test.js` (line 267, and scan the new main file and the new preload) | `npm test` green; a live session shows the new window; the popup receives no partials |
| 4 | `PopupApp.tsx`, `components/LiveTranscript.tsx`, `live/live-api.ts` | update `l3-popup-settings.test.mjs` (the popup never shows live text) | `npm run gate` green |
| 5 | none (owner's PC, section 3) | the seven checks | Checks pass, or the switch default is flipped and they pass |

Order: 1, then 2 and 3 side by side, then 4, then 5. Package 4 must not land before 3 or live text disappears.
MM3-0025 (this plan: coverage and hazards pass, consensus STRONG) was unsure about file ownership (0.37). Since then
the reset handler and its only caller sit together in package 3 (`ipc-contract.test.js` fails a handler that no
renderer invokes). MM3-0026 on the revised plan: ownership, bounds and fallback pass, "build as planned" 0.81; its
gate still fails on an unnamed gap rated medium (0.43), which was not drilled.

## 5. Migration and undo

- `livePreviewWindow` keeps its name, type, default (on) and meaning. No migration. Off still means no preview.
- Bounds live in their own file, `live-preview-bounds.json` in userData, so bad bounds can never harm settings.
- Missing: default place (bottom centre of the main screen, 420 x 130); nothing is written until the first drag.
- Corrupt: the `.bak` copy if good, else the default; logged once; replaced by the next drag.
- Unreadable or out of range: the default for this run; an unreadable file is not written over (`atomic-json` rule).
  Every show goes through `fit()`, so even a record that passes `sanitize()` cannot put the window off screen.
- Reset position (Settings): deletes the record and its `.bak`, and moves a visible window to the default at once.
- Undo: revert package 4, then 3. Older versions ignore the bounds file; the setting reads the same both ways.

## 6. Left out

- Text size, font and theme controls: one fixed size, as assumed.
- Transparency and click-through: transparent Electron windows cannot be resized.
- A preview for dictation (Ctrl+Alt+Z): Live Transcribe only.
- Auto-hide timer after stop.
- Selecting or copying text in the preview: the final text is already on the clipboard and in the tray popup.
- Bringing the preview back mid-session after x: it returns at the next start.
- Snap to edges, per-screen memory, keyboard move and resize.
- Handing focus back to the user's app in the fallback mode.
- Any change to `live-control.js` or `live-typer.js`: held words and the untyped tail behave as today.
- `liveAbortOnInput` on (default off): a press on the preview pauses typing, like any other press.
- A drag across two screens with different scaling: not designed for, only check 7.

## 7. Decisions for the owner

1. **Confirm the three assumptions**: text stays after stop until x or the next live start; Live Transcribe only; one fixed text size. Recommendation: yes to all three.
2. **Default place**: bottom centre, not the mockup's bottom right, because the tray popup opens bottom right and the preview sits above it. Recommendation: bottom centre.
3. **x during a session**: hides it until the next start, or turns the setting off for good. Recommendation: until the next start; the Settings switch turns it off for good.
