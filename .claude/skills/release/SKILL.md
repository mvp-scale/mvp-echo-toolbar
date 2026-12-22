---
name: release
description: Release MVP-Echo Toolbar (version bump, Release to Main, CI exe build, publish the GitHub Release). Use for any release, version bump, gh workflow run, or CI build drift.
---

### Release Process — 3-step manual pipeline (the workflows do NOT auto-publish a Release)

**STEP 0 — fix `gh` auth FIRST (the trap that cost a whole session):** `gh` defaults to a
**read-only** account, so `gh workflow run` fails with `403: Must have admin rights`. Switch first:
```bash
gh auth switch -u mvp-scale    # admin + 'workflow' scope — required to dispatch workflows / create releases
```
`git push` works even when this is wrong (it uses the SSH write key, separate from the gh HTTP
token) — a working push does NOT mean gh can dispatch. Always switch first.

**STEP 1 — bump version on `dev`:** edit `mvp-echo-toolbar/package.json` (the only version file); commit + push `dev`. The `v{version}` tag must not already exist.

**STEP 2 — Release to Main:** `gh workflow run clean-release.yml` (or Actions → "Release to Main").
Force-pushes a **cleaned** `dev`→`main` (strips `.dev-only` patterns) and creates the `v{version}` tag.
**NEVER push `main` by hand — always this workflow.**

**STEP 3 — build the exe on GitHub (provenance):** `gh workflow run build-electron-app.yml --ref main`
(run AFTER step 2 so it builds the released code; default ref is `main`, be explicit). Uploads the
Windows exe as a workflow **artifact** — CI-built from committed code, never a hand-built binary.

**STEP 4 — publish the public Release:**
```bash
gh run download <build-run-id> -n MVP-Echo-Toolbar-Windows-Portable --dir /tmp/rel
gh release create v{version} "/tmp/rel/MVP-Echo-Toolbar-{version}.exe" \
  --title "MVP-Echo Toolbar {version}" --notes "..."
```
Verify: `gh release view v{version}` shows the asset and `draft=false`.

**Version lives only in `mvp-echo-toolbar/package.json`.**
**Docs-only changes need no rebuild/release.**

**CI hazard:** `package-lock.json` is gitignored → CI `npm install` is unpinned and drifts (broke
3.0.23 via `@noble/hashes` 2.x; pinned via `overrides` in inner `package.json`). To make CI
byte-reproducible: commit a lockfile + switch the build workflow to `npm ci` (deferred — ask first).
