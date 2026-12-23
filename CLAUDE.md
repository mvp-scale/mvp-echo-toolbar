
## Code search

Use whatever search tool fits (`/usr/bin/grep -rn` is fine). `grep` on this machine may be an aOa index
wrapper; aOa is optional here, not required, for you or for subagents.

MM3 guidance is in `AGENTS.md` (imported at the end of this file). Before writing an MM3 request, also run
`mm3 agent probe`, and pass both rules to any helper that runs MM3.

# CLAUDE.md

## What this is

MVP-Echo Toolbar: a private voice-to-text app for Windows 11 (Electron, one portable exe, lives in the system tray).
Current release: see `gh release list`. **Read `mvp-echo-toolbar/GO.md` first**: what is going on now, what is open, what bites.

- **Ctrl+Alt+Z, record:** talk, press again, the text is on the clipboard.
- **Ctrl+Alt+X, live:** the words are typed into the app you are in while you speak. Another window in front pauses it.
- **The live line:** one thin line on screen for both keys: the toolbar's own icon, the words, Stop. It can lie anywhere, the
  taskbar included, and never takes the focus.

## Core goals

1. **Private:** audio stays on the user's PC, or goes to a speech server they run themselves. No telemetry.
2. **Zero friction:** download, run, talk. A small CPU model is bundled.
3. **Never lose or misplace words:** they go to the window the user chose, or to the clipboard. Dictated text is never logged.
4. **Looks and feels native on Windows 11.** Quiet at runtime.

## Where things are

| Path | What |
|---|---|
| `mvp-echo-toolbar/` | The app. Everything below is inside it |
| `app/main/main-simple.js` | Entry point: windows, hotkeys, tray, wiring |
| `app/main/live-panel-*.js`, `panel-bounds.js` | The live line: what it says, its window, where it goes |
| `app/main/live-type/`, `live-finish.js`, `inject/` | Live typing: target window, leftover words, Win32 calls (koffi) |
| `app/stt/` | Speech engines and the model registry (CPU through sherpa-onnx, own server) |
| `app/renderer/app/` | The pages: `CaptureApp.tsx` (hidden, microphone and GPU models in `webgpu/`), `PopupApp.tsx` (tray popup), `panel/` (the line) |
| `app/preload/` | The only bridges between pages and main |
| `test/`, `testkit/` | Tests and their stand-ins |
| `GO.md`, `_review/` | Hand-off notes, plans, research (never shipped to `main`) |
| `../mvp-echo-toolbar-docker/`, `../mvp-echo-toolbar-server/` | The GPU speech server |

## Commands

Run in `mvp-echo-toolbar/`:

- `npm run gate`: the full check (types, tests, build). One test needs the bundled model file and fails on the Linux dev box only.
- `scripts/build-win-local.sh`: a Windows **test** exe from Linux, about 3 minutes, `dist/*-local.exe`. Never released.
- `scripts/panel-check-main.js`: the live line in real Electron with real mouse events (its header has the command).

## Git Workflow

**Branches**: `dev` (daily work) → `main` (clean releases only)

**Daily work**: Commit/push to `dev` normally. No CI runs on dev.

**Dev-only files**: Edit `.dev-only` to control what's excluded from `main`.

**NEVER cherry-pick commits to main** — always use the "Release to Main" workflow.
The workflow handles the dev→main sync correctly by force-pushing a cleaned
version of dev. Manual cherry-picking breaks this flow.

**Releases**: use the `release` skill. **NEVER push `main` by hand**; always the "Release to Main" workflow.
The version lives only in `mvp-echo-toolbar/package.json`. Docs-only changes need no rebuild or release.

## Critical Rules

- **NEVER commit or push without explicit user approval** - always show the user what changed and wait for them to say "commit" or "check it in". Do not auto-commit after writing code. The user must review changes before anything is committed.
- **Always work on `dev` branch** - main is for releases only
- **Never commit secrets** - no API keys, credentials, or .env files
- **Audio temp files** - always clean up after transcription
- **Mock up UI changes first**, and do not open browsers or start servers without asking
- **Plain, short answers**: what to do next comes first

@AGENTS.md
