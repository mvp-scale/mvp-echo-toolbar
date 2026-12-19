
## Code search

Use whatever search tool fits (`/usr/bin/grep -rn` is fine). `grep` on this machine may be an aOa index
wrapper; aOa is optional here, not required, for you or for subagents.

MM3 guidance is in `AGENTS.md` (imported at the end of this file). Before writing an MM3 request, also run
`mm3 agent probe`, and pass both rules to any helper that runs MM3.

# CLAUDE.md

## Project Purpose

MVP-Echo is a Windows 11 desktop voice-to-text toolbar using local Whisper models. Privacy-first transcription with no cloud dependencies.

## Core Goals

1. **Local-first**: All transcription runs on-device (CPU or CUDA GPU)
2. **Zero-friction**: Works immediately with native engine, no Python setup required
3. **Privacy**: No telemetry, no cloud, audio never leaves the machine
4. **Windows 11 native**: Designed for Windows 11 with MVP Scale design system

## Tech Stack

- **Desktop**: Electron 28 + React 18 + TypeScript + Vite
- **STT Engine**: Faster-Whisper (Python) with dual-engine architecture
- **Styling**: Tailwind CSS with MVP Scale design system
- **Packaging**: electron-builder (NSIS installer + portable exe)

## Essential Commands

```bash
npm run dev          # Start development (Vite + Electron)
npm run build        # Build frontend
npm run dist         # Package installer + portable exe
```

## Git Workflow

**Branches**: `dev` (daily work) → `main` (clean releases only)

**Daily work**: Commit/push to `dev` normally. No CI runs on dev.

**Dev-only files**: Edit `.dev-only` to control what's excluded from `main`.

**NEVER cherry-pick commits to main** — always use the "Release to Main" workflow.
The workflow handles the dev→main sync correctly by force-pushing a cleaned
version of dev. Manual cherry-picking breaks this flow.

### Release Process — 3-step manual pipeline (the workflows do NOT auto-publish a Release)

**STEP 0 — fix `gh` auth FIRST (the trap that cost a whole session):** `gh` defaults to a
**read-only** account, so `gh workflow run` fails with `403: Must have admin rights`. Switch first:
```bash
gh auth switch -u mvp-scale    # admin + 'workflow' scope — required to dispatch workflows / create releases
```
`git push` works even when this is wrong (it uses the SSH write key, separate from the gh HTTP
token) — a working push does NOT mean gh can dispatch. Always switch first.

**STEP 1 — bump version on `dev`:** edit BOTH `mvp-echo-toolbar/package.json` (canonical) and root
`package.json` to the new version; commit + push `dev`. The `v{version}` tag must not already exist.

**STEP 2 — Release to Main:** `gh workflow run clean-release.yml` (or Actions → "Release to Main").
Force-pushes a **cleaned** `dev`→`main` (strips `.dev-only` patterns) and creates the `v{version}` tag.
**NEVER push `main` by hand — always this workflow.**

**STEP 3 — build the exe on GitHub (provenance):** `gh workflow run build-electron-app.yml --ref main`
(run AFTER step 2 so it builds the released code; default ref is `main`, be explicit). Uploads the
Windows exe as a workflow **artifact** — CI-built from committed code, never a hand-built binary.

**STEP 4 — publish the public Release:**
```bash
gh run download <build-run-id> -n MVP-Echo-Toolbar-Windows-Portable --dir /tmp/rel
gh release create v{version} "/tmp/rel/MVP-Echo Toolbar {version}.exe" \
  --title "MVP-Echo Toolbar {version}" --notes "..."
```
Verify: `gh release view v{version}` shows the asset and `draft=false`.

**Version is canonical in `mvp-echo-toolbar/package.json`** (root kept in sync).
**Docs-only changes need no rebuild/release.**

**CI hazard:** `package-lock.json` is gitignored → CI `npm install` is unpinned and drifts (broke
3.0.23 via `@noble/hashes` 2.x; pinned via `overrides` in inner `package.json`). To make CI
byte-reproducible: commit a lockfile + switch the build workflow to `npm ci` (deferred — ask first).

## Critical Rules

- **NEVER commit or push without explicit user approval** - always show the user what changed and wait for them to say "commit" or "check it in". Do not auto-commit after writing code. The user must review changes before anything is committed.
- **Always work on `dev` branch** - main is for releases only
- **Never commit secrets** - no API keys, credentials, or .env files
- **Audio temp files** - always clean up after transcription
- **Dual-engine fallback** - native engine is default, Python engine optional

## Architecture Map

```
app/
  main/       → Electron main process
  renderer/   → React UI (Vite)
  stt/        → Speech-to-text engines
  audio/      → Audio capture utilities
python/       → Whisper service (subprocess)
standalone-whisper/  → PyInstaller build
```

## Reference Documentation

For detailed information, see `.claude/docs/`:
- `project-structure.md` - Complete folder/file explanations
- `development.md` - Setup, commands, workflow details
- `architecture.md` - Technical implementation details

## Path-Specific Rules

See `.claude/rules/` for context-specific guidance:
- `electron.md` - Electron main process patterns
- `react.md` - React/renderer conventions
- `python.md` - Python/Whisper service guidelines
- `stt.md` - STT engine implementation rules
@AGENTS.md
