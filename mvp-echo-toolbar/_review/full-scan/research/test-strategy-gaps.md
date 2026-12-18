# Test strategy map and gaps (read-only pass, 2026-12-17, HEAD ed3701c)

Tags: V = read in repo/commit now; A = assumption, not run.

## 1. What each layer actually executes

| Layer | Command / where | Really executes | Cannot prove |
|---|---|---|---|
| Unit gate (L1) | `npm run gate` = typecheck + `node --test` on `test/*.test.{js,mjs}` + `vite build` (package.json:21-22, V) | Node logic, IPC contract, registry lint, e2e switching with fakes (`test/e2e-switching*.test.js`). No Electron, no Windows, no GPU, no real model files. Known reds in `test/fixtures/e2e-known-red.json` (NEXT-BUILD/local-test-chain, V) | Windows behaviour, real models, real mic, real GPU, packaging |
| CI gate on windows-latest | `test.yml` runs `npm install` + `npm run gate` (V test.yml:50-54) | Same gate on native Windows: paths, temp dirs, file locks in unit tests | Real GPU, real speed, Electron UI, real downloads at scale |
| Wine CPU check (L2) | `npm run wine-check` (package.json:19; scripts/wine-check.mjs) | Real shipped sherpa Windows exe under Wine, real pinned files with sha256, real dictation on `test/fixtures/wine-ref/ref.wav`, WER, plus negative control (wrong cwd must fail) (local-test-chain.md, V) | Electron, UI, installer, Windows paths, DLL search, GPU rows, cactus (not yet wired, all-models-plan §5 says "extend to cactus") |
| wine-check in CI | **not run in any workflow** (grep of .github/workflows, V) | nothing | everything above, on CI |
| App check (L3) | `npm run app-check` (package.json:18; scripts/app-check.mjs) | Real Electron 43 from source, headless, popup UI + IPC + switching (test/app-e2e). Uses Linux sherpa at `/tmp/probe-sherpa` | GPU rows, Windows, the packaged exe (it spawns electron on source, not dist exe) |
| app-check in CI | **not run in any workflow** (V) | nothing | everything above |
| CI build | `build-electron-app.yml`: `needs: gate` (V :10-14), then `npm run dist` = fetch-engines, typecheck, vite build, electron-builder (package.json:12) (V) | Packages the exe on windows-latest; uploads artifact | Behaviour of the exe; `dist` does NOT run `npm test` or wine/app checks, only the gate job does |
| Manual Windows run (L4) | maintainer's PCs (XPS 15 with GTX 1650 hybrid, RTX Ampere desktop) (session-handoff-facts.md, V) | The CI exe, real GPU, real mic, real typing, real speed | Anything not run; no logs are automated; evidence is his word, not a report file |
| Registry evidence test | `test/model-registry.test.js:70-72` | Every `ready` CPU row must have `evidence.date` and `wer <= 0.3` | GPU `ready` rows are not checked by that test (V for the test body; A that no GPU row is excluded) |

Not built yet (all-models-plan.md §5, V): L1.5 Node ORT-wasm conformance, L2w Windows native CPU check, L3s SwiftShader nightly, L4 `--gpu-lab`, L5 in-app self-test, `model-conformance.yml`.

## 2. Past failures that reached a user or a Windows run

| Failure (commit / doc) | Layer that should have caught it | Did it? | Why not |
|---|---|---|---|
| `34452a8` capture-plan not ESM, CI build failed (V, commit body) | Gate `vite build` | Caught, but only after push (CI build run 31932659404) | Commit was not gated locally before push |
| `1649d4a`, `290d21e`, `78016b4`, `1551504`, `ed3701c` Windows-only test assumptions (TEMP, unzip, ENOSPC, path separators) (V) | Windows CI gate (`test.yml`) | Yes, each found by the windows-latest gate | Only after push; five fix commits in a row |
| `cb20001` concurrent `ensureModel` EPERM on rename of `.part` on Windows (V) | Windows CI gate or a Windows download test | No: found on first real Windows run | No test runs concurrent ensures against a real file system on Windows |
| `6b02b27` first-run download could never finish (180 s total init budget, 2.3 GB fp32 payload) (V) | Slow-link download test (loopback throttle) | No: found on a real first run | No layer simulates a 13 MB/s link or a multi-GB payload |
| `62036eb` orchestrator "ready" but next hotkey fell back to CPU, CPU recording dispatched to WebGPU and dropped (V) | App check (L3) with a real worker | No | App check has no GPU; wiring between renderer worker and main only seen on the real GPU run |
| `7974adc` fp16 path replaced by an unproven `model://` scheme, destructive (V) | Real-model GPU check (L4 / L3s) | No: found by his PC | No real-model load in any automated layer |
| `91a1d10` "never run on an engine the user did not choose" (silent CPU fallback) (V) | Unit test on the selection record | Not verified (A: a unit test likely exists in `engine-selection.test.js`, I did not check) | Behaviour seen only in a real run where the GPU was still loading |
| `b0b6d08` four wiring defects found on the XPS (GPU path, boot from cache, CPU/GPU switching, endpoint) (V) | App check / e2e | No | Wiring across real main/renderer/worker with real files |
| `e721656` / `8888f0d` sherpa CPU sidecar cwd bug (0xc0000409 / .data class) (V: local-test-chain.md) | wine-check negative control | Yes, locally, by design | Not in CI, so a regression reaches a build without it |
| Phonon decoder row changed to fp32 after 3.2.1, "unverified" (session-handoff-facts.md, V) | Ship gate: `ready` needs evidence | No: shipped as an unverified change | Evidence rule (all-models-plan.md:151-161) is only partly enforced (see §3, class 6) |
| Redux GPU: ORT-JSEP bundle fails a Conv kernel (lab findings, handoff, V) | L3s SwiftShader real-model (planned, not built) | No: found by the lab agent, not by our tests | L3s not built |
| Whistle "works" but weak with background music; row marked `experimental` (V handoff) | Eval-v1 pooled WER threshold (plan §4) | Partly | Eval-v1 WER gate not wired into the row status |

## 3. Failure classes no current layer catches, and the cheapest real check

| # | Failure class | Cheapest real check | Tag |
|---|---|---|---|
| 1 | **Packaged exe never run by any test.** app-check spawns Electron from source; the artifact is never launched. | Add a windows-latest job after `build-electron-app.yml` that downloads the artifact and runs a `--self-test` or headless flag from the packaged exe, then asserts one pass line. Runner has a desktop session (A). | A |
| 2 | **CPU rows only tested under Wine.** Native Windows exe with native paths, DLL search, PATH length is untested. | Run `wine-check`'s logic natively on windows-latest: same pinned exe from `engines.lock.json`, same wav, same WER. Already designed as L2w (all-models-plan.md §5). Cost: one job, no Wine. | V (plan) / A (cost) |
| 3 | **wine-check and app-check never run in CI.** A regression in either reaches the build. | Add both to the build job's `needs` on ubuntu-latest (no GPU needed). Wine-check on Linux CI needs Wine installed (A). | V (not in workflows) |
| 4 | **GPU rows: no real adapter anywhere except his PCs.** Kernel, f16, memory, device-lost failures. | Software adapter (SwiftShader / WARP) on windows-latest or ubuntu nightly (L3s). Catches EP kernel failures (JSEP Conv class), not memory/speed. | A (cost); V (L3s planned) |
| 5 | **Real GPU evidence is his word, not a report.** No logs, no per-row JSON. | `--gpu-lab` mode in the same exe writing `lab-report.json` per row (all-models-plan §5 L4). Optional: a self-hosted runner label on his XPS/Ampere PC that runs it per test build. Security caveat: self-hosted runners on a repo accept jobs from PRs; use only on `workflow_dispatch` (A). | V (designed) / A (self-hosted) |
| 6 | **Picker shows rows without evidence at the stage that ships.** The registry test (test/model-registry.test.js:70) checks only CPU `ready` rows; GPU `ready` rows and `experimental` rows are not blocked. | Ship gate test: every row shown in the picker must be `ready` with an evidence record of the right layer (CPU: L2 + L2w; GPU: L4 report, non-swiftshader, no device loss), otherwise `blocked` with a `blockerSource`. Fail `npm run gate` on violation. Cheap, pure Node. | V (rule in plan) / A (current gap, based on the test body) |
| 7 | **Concurrency and file-lock races on Windows** (cb20001). | Windows gate test: run three `ensureModel` calls on the same `.part` file in a temp dir on windows-latest. Cheap; already in the Windows gate. | A |
| 8 | **Slow link and large payloads** (6b02b27). | Loopback model server throttled to ~10 MB/s with a fake 2.3 GB sparse payload, asserting init does not hit a total budget. Runs on Linux and Windows. | A |
| 9 | **Real microphone and real typing** (live mode types into focused field). No layer. | Inject a WAV through the capture path (no mic) in app-check; typing: assert the injected text on a test edit control in the windows gate (A). Real mic stays L4. | A |
| 10 | **Silent fallback and wiring between worker and main** (62036eb, b0b6d08). | app-check scenario: select GPU, force adapter to unavailable (stub), assert the recording is refused with a message, never dispatched to CPU silently. Software-adapter variant needs (4). | A |
| 11 | **Build passes without running the gate's app-level checks.** `npm run dist` does not run tests (package.json:12), only the `gate` job does. | Add `npm run app-check -- --no-build` to the gate job on ubuntu. | V |

## Suggested order (cheapest first, no GPU needed)
1. Gate ship-rule test (class 6) and add `app-check` + `wine-check` to CI (class 3). Pure Node or ubuntu runs.
2. Packaged-exe smoke (class 1) and native-Windows CPU check (class 2) on windows-latest.
3. Windows race and slow-link tests (classes 7, 8).
4. `--gpu-lab` report and optional self-hosted runner (class 5), only with his go.

No builds, installs, or edits were made in this pass. Reads only.
