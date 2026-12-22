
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

## Commands

Run npm commands in `mvp-echo-toolbar/`; `npm run gate` is the full check.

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

## Reference Documentation

For detailed information, see `.claude/docs/`:
- `project-structure.md` - Complete folder/file explanations
- `development.md` - Setup, commands, workflow details
- `architecture.md` - Technical implementation details

@AGENTS.md
