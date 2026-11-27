# H1 process/hygiene inventory (inner folder, read-only on app code)

## 1. Test gate
- `npm run typecheck` (tsc --noEmit): PASS, 2.3s, no output.
- `npm test`: BROKEN as written. `node --import ./testkit/register-ts.mjs --test test/` fails on Node 22.23.5 with ERR_UNSUPPORTED_DIR_IMPORT (directory arg). Exit 1, 0 tests run. package.json:"test".
- Workaround run (explicit file list, same loader): 313 tests, 70 suites, 313 pass, 0 fail, 0 skipped, 120.6s. No warnings. BRIDGE.md "313" is correct; "34 tests" (BRIDGE.md:209) is stale.
- 23 test files in test/ (*.test.js / *.test.mjs). testkit/ has electron-stub.js, fake-worker.mjs, register-ts.mjs, ts-loader.mjs.

## 2. Test coverage (app/ sources, sorted by line count, untested only)
NO TEST, by lines:
- app/renderer/app/audio/warning-sound.ts 237
- app/renderer/app/PopupApp.tsx 240 (listed in full map below)
- app/stt/adapters/remote-adapter.js 519
- app/stt/whisper-remote.js 447
- app/renderer/app/components/WelcomeScreen.tsx 141
- app/renderer/app/components/TranscriptionDisplay.tsx 74
- app/stt/webgpu-model-manager.js 43
- app/stt/engine-port.js 109
- app/renderer/app/audio/completion-sound.ts 30
- app/renderer/app/audio/start-sound.ts 37
- app/renderer/app/popup-main.tsx 35
- app/renderer/app/welcome-main.tsx 42
(Full per-file map: see the coverage listing; 12 of 47 source files have NO TEST by filename grep. Coverage is name-matched, so indirect coverage via main.tsx/CaptureApp.tsx imports is not counted.)
Sorted by line count, the tested-but-large risk: app/stt/engine-manager.js 1002 lines (5 tests), app/main/main-simple.js 1129 lines (2 tests, both indirect), CaptureApp.tsx 838 (5 indirect), AudioCapture.ts 773 (1 test), SettingsPanel.tsx 739 (3 indirect).

## 3. Packaging
- build.files: app/**/*, dist/renderer/**/*, node_modules/**/* (minus parakeet.js), package.json. Excludes dist/win-unpacked, dist/*.exe, blockmaps, builder yml.
- build.extraFiles: app/stt -> resources/stt. This ships app/stt TWICE (inside asar via app/**/* and as raw files).
- build.extraResources: sherpa-onnx-bin (180M) and sherpa_onnx_models/...110m-en-int8 (path is a symlink to /home/corey/projects/mvp-echo-toolbar/sherpa_onnx_models, which is EMPTY on disk, 0 bytes; the build will fail or ship nothing unless the models are present on the build box).
- Flag: app/** ships app/renderer sources (raw .tsx/.ts) alongside dist/renderer (25M built). Renderer sources and test html pages (test-audio-capture.html, test-webgpu.html) ship.
- Flag: node_modules/** ships everything except parakeet.js (node_modules total 554M). devDependencies (electron, electron-builder, vite, typescript, tailwind, etc.) are not excluded by the files list, though electron-builder normally prunes devDeps; not verified.
- Sizes on disk: app 592K; dist/renderer 25M; node_modules 554M (parakeet.js 134M excluded); sherpa-onnx-bin 180M.
- Built output present: dist/"MVP-Echo Toolbar 3.1.0.exe" 214M (223,377,923 bytes); dist/win-unpacked 708M; dist/renderer 25M.
- target: portable x64 only. win.verifyUpdateCodeSignature=false, forceCodeSigning=false. CSC_IDENTITY_AUTO_DISCOVERY=false in CI. NO code signing configured.
- Auto-updater: none found in package.json deps; not searched further (no electron-updater dep).

## CI / workflows (.github/workflows)
- build-electron-app.yml:46 `npm install` (not `npm ci`); no lockfile committed, so CI is unpinned. Pins via "overrides" @noble/hashes 1.8.0 only.
- build-electron-app.yml:55 `npm run dist`, :62 upload-artifact.
- clean-release.yml: dev->main cleaned force-push and tag (per CLAUDE.md).
- `npm run dist` runs clean+typecheck+build but does NOT run `npm test` (package.json:"dist"). Tests are not a release gate.

## Lockfile
- No lockfile tracked (`git ls-files | grep lock` empty). .gitignore:"package-lock.json" and "yarn.lock". My npm commands left no tracked file changed; git status clean for lockfile.

## 4. Dependencies
- npm outdated (declared/current/latest): electron 43.4.0 -> 45.5.0; electron-builder 26.15.3 -> 26.18.0; react 18.3.1 -> 19.3.1; vite 5.4.21 -> 8.4.0; tailwindcss 3.4.19 -> 4.3.5; typescript 5.9.3 -> 7.0.2; node-fetch 2.7.0 -> 3.3.2 (major); form-data 4.0.5 -> 4.0.6; concurrently 8.2.2 -> 10.0.7; @vitejs/plugin-react 4.7.0 -> 6.3.0.
- npm audit --omit=dev: 1 high (form-data 4.0.0-4.0.5, GHSA-hmw2-7cc7-3qxx, CRLF injection). Fix via npm audit fix. Installed is 4.0.5, wanted 4.0.6. Only 1 vuln total.
- Used in app/: form-data (app/stt/adapters/remote-adapter.js:88, app/stt/whisper-remote.js:179), node-fetch (remote-adapter.js:19, whisper-remote.js:9). Both are USED, not unused, and both are runtime deps. Note node-fetch 2.x is CJS, and the form-data use is for remote/Python-era engine paths.
- parakeet.js is in devDependencies (package.json) but imported in app/renderer/app/webgpu/inference-worker.ts (runtime code in shipped renderer). Used at runtime, declared dev-only. Also excluded from the exe via files "!node_modules/parakeet.js/**" yet it's needed by the worker; the built bundle may inline it (not verified).
- @types/* and react is in dependencies; react-dom too. Fine.

## 5. Repo hygiene
- Tracked files: 129 total (app 50, _review 38, test 23, testkit 4, assets 2, config 4).
- Tracked _review/ (38 files, ~1.8M) is tracked. Check .dev-only: _review is NOT in .dev-only, so it would ship to main. (Not verified against main branch contents.)
- Largest tracked: _review/RELIABILITY-PLAN.md 64K, app/main/main-simple.js 44K, app/renderer/app/CaptureApp.tsx 44K; assets/*.png 28-40K.
- Leftovers on disk, all in repo root: ffmpeg-essentials.zip, ffmpeg-master-latest-win64-lgpl/ and mvp-sherpa-demo (listed by git ls-files grep: they are TRACKED per the grep output). Check: root-level listing shows them; they appear in git ls-files output, so tracked. Verify with `git ls-files` at repo root (not the inner folder), and they are likely dev-only.
- test-audio-capture.html and test-webgpu.html are tracked in app/renderer/ and get shipped via app/** into the asar.
- dist/ and sherpa-onnx-bin are ignored by .gitignore (dist/ yes; sherpa-onnx-bin ignored via root .gitignore:86 line).
- Stale docs:
  - BRIDGE.md:16 and :101 say 313 tests (correct); BRIDGE.md:209 says 34 tests (stale).
  - CLAUDE.md:70 "Electron 28" (actual electron 43.4.0, package.json:42).
  - CLAUDE.md:71 "STT Engine: Faster-Whisper (Python) with dual-engine architecture" (actual: native sherpa/WebGPU/local-sidecar/remote adapters in app/stt/adapters; no whisper_service.py in app/; contradiction).
  - .claude/rules/react.md:34 "WebM format" matches AudioCapture.ts:246 (audio/webm) — consistent.
  - .claude/rules/react.md:39 Ctrl+Alt+Z matches main-simple.js:138 and tray-manager.js:12 — consistent.
  - .claude/rules/electron.md:8 "main-simple.js" entry: matches package.json main.
  - .claude/rules/stt.md says engines: native whisper-standalone.exe then Python whisper_service.py; code has sherpa-onnx-bin and WebGPU. Stale.
  - .claude/rules/python.md references python/ and whisper_service.py; not present in the inner app/ tree.

## 6. Logging
- app/main/logger.js: writes to logPath via fs.appendFile with single in-flight batch (logger.js:29-54); sync fallback appendFileSync (:99).
- Size cap: MAX_LOG_BYTES = 5 MB (logger.js:6). On overflow it keeps the last half (writeFileSync of data.slice, logger.js:42-46). Rotation: truncation-in-place, not rotated files. There is a clear function at logger.js:109.
- Log level: none found (no LOG_LEVEL/level control in logger.js).
- Privacy: console.log/log calls in app/stt include transcribed text: local-sidecar-adapter.js:125 `log('...parsed text: "' + text + '"')`; whisper-remote.js:251 and :393 log segment text. These go to the console/log file, so transcribed text IS written to the log (the logger wraps log()). Audio itself is not logged (no buffer writes found in grep).
- Also: remote-adapter.js:146 logs the error object.

## Gaps
- Did not run electron-builder or npm run dist (not requested; would take long).
- Unverified: whether devDependencies are pruned from the asar; whether the built renderer inlines parakeet.js; whether main branch contains _review/.
