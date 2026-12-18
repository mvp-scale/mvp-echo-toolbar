# MM3 front-run of the 3.2.3 plan (2026-12-17)

Read-only. Plan read: `VERDICT-3.2.3.md`. Working tree read at the time of the run (wave 2 still moving, so paths and line numbers can shift).
MM3 runs: MM3-0021 (Whistle GPU), MM3-0022 (registry), MM3-0023 (persistent host), MM3-0024 (Cohere + Fluid Mini GPU), MM3-0025 (Parakeet v2 / Redux GPU wiring). All `class`, quick depth, 12 questions each. Every one returned `gate: fail`, which is normal for a sweep; the failing questions are the findings. Numbers in brackets are MM3's probability that the answer is "yes". Lines marked **mine** are my own reading, not MM3.

## Bottom line

No loader's tests exercise the path that ships. Every model-run test uses a fake, `onnxruntime-node` on Linux CPU, or a Wine run, and the model-run tests skip themselves on a clean machine. The loader code itself (`load()` in `whistle-js.ts`, `cohere.ts`, `fluid-mini.ts`, the sherpa addon worker) is run by no test. Registry "ready" for `webgpu-parakeet-0.6b` has no evidence at all. Three silent fallbacks exist (parakeet.js WASM, parakeet.js CDN, persistent host to spawn). Fix list at the end, ordered.

## Q1. Does the shipped path equal the tested path?

Verdict: **NO for every loader.**

| Loader | Tested path | Shipped path | MM3 | Evidence |
|---|---|---|---|---|
| Whistle GPU | `test/whistle-js.test.mjs` tests pack parsing and byte rebuild only. It never calls `load()` with a real ORT session, never asserts fp16 vs fp32 file choice, never asserts the encoder EP | `load()` creates the encoder on `webgpu` and the decoder on `wasm` via the aliased `ort.webgpu.bundle.min.mjs` | MM3-0021 q1 [0.07], q2 [0.12], q3 [0.04] | `whistle-js.ts:116-164`; fp16/fp32 choice `:120`; EPs `:151-154` |
| Cohere GPU | Shared core `cohere-ort.mjs` run on `onnxruntime-node` (Linux CPU), never `cohere.ts` `load()` | `cohere.ts` on `onnxruntime-web` webgpu bundle, file:// | MM3-0024 q1 [0.85], q2 [0.88], q3 [0.63] | `test/cohere-ort.test.mjs:99-101`; `cohere.ts:44-62` |
| Fluid Mini GPU | Same: `fluid-mini-ort.mjs` parity on "Linux CPU, ORT 1.30.0" via `onnxruntime-node`. The only look at `fluid-mini.ts` is a source-text read | `fluid-mini.ts` on the web bundle | MM3-0024 q1-q3 | `test/fluid-mini.test.mjs:66-68`, `:85` (reads the .ts as text); mine |
| Redux GPU / v2 GPU (parakeet.js) | Alias and copy list are tested (`ort-assets.test.mjs`); no test runs a session | Wiring itself is sound: `ortWasmPaths` resolves to the copied folder, set before init, same ORT instance | MM3-0025 q1 [0.94], q2 [0.89], q3 [0.88] (these three are the good news) | `ort-wasm.ts`, `inference-worker.ts:55-70` |
| Persistent host | Every test injects a fake host (`createAddonHost` stub); the real `sherpa-onnx-node` is not installed here, so the real worker never runs | `addon-worker.js` in a worker thread on the native addon, from `app.asar.unpacked` | MM3-0023 q1 [0.03]; mine: `node_modules/sherpa-onnx-node` absent, test header says "no model or native addon needed" | `test/persistent-host-addon.test.mjs:1-2,18-27`; `addon-backend.js:41-48` |

Same ORT bundle, same file URLs, file:// origin, same registry row, same fp16/fp32 choice: none of these is asserted by a test for Whistle, Cohere or Fluid Mini. Only the build-time alias and the copied file names are tested (and they are consistent: asyncify pair, `ort.webgpu.bundle.min.mjs`, installed 1.30.0, mine).

Packaging risk, persistent host (MM3-0023 q3 [0.62]): `package.json:36-42` lists `sherpa-onnx-node` 2.0.4 only; `sherpa-onnx-win-x64` appears in `asarUnpack` (`package.json:110-111`) but not as a dependency. It is an optional dependency of the addon, so it should install on Windows CI, but nothing proves the unpacked `.node` loads inside the packaged exe. UNKNOWN until a packaged smoke test.

Fix:
1. One packaged-exe smoke per loader that asserts the loaded model's real EP (see Q3) and prints it. Whistle: encoder `webgpu`, decoder `wasm`, variant fp16 or fp32.
2. A test that calls `load()` in each .ts loader with a stub `ort` and asserts the `executionProviders` arrays and the encoder file chosen (cheap, runs everywhere).
3. A test that requires the real `sherpa-onnx-node` (fail, not skip, when `CI` is set) and decodes the reference clip through `createWorkerHost`.

## Q2. Does any row say "ready" without evidence at the stage that ships?

Verdict: **YES, one hard case, two soft cases.** Run MM3-0022 (goal p 0.17, gate fail).

- **`webgpu-parakeet-0.6b` is `ready` with no `evidence` and every file `sha256: null`** (MM3-0022 q1 [0.98], q7 [0.98]). `model-registry.json:82-85` (status), sha256 nulls from `:34` on and throughout its variants. Cause: the evidence rule only covers CPU rows (`model-registry.js:122-129`, `test/model-registry.test.js:70-73`; MM3 q2 [0.86]). The one row the whole GPU story rests on has no measured run in the registry and no integrity hash.
- **`local-parakeet-redux` is `ready` on one 6.6 s clip with WER 0** (`model-registry.json:570-576`) while its own notice reports 13.86 % int8 vs 7.62 % fp32 English WER (MM3 q3 [0.93], q4 [0.95]). The test gate is only `wer <= 0.3` plus a date (`test/model-registry.test.js:72`, MM3 q5 [0.48], unsure). VERDICT-3.2.3 section 3 step 4 says to demote this row; the tree still has it `ready` (**mine**, and `test/model-registry.test.js:31-33` pins it as ready).
- `webgpu-whistle-gpu` is correctly `experimental`, but its `requires.shaderF16` is `null` (~`model-registry.json:963`) even though the fp16 variant fails with `model-unavailable` without shader-f16 (`whistle-js.ts:121-123`) (MM3-0022 q9 [0.81]).
- CPU ready rows (`local-fast`, `local-whistle`) do have Wine evidence from the real Windows binaries, so the stage matches for them (MM3-0022 q6 [0.30], i.e. no mismatch). Wine is not a Windows machine, but it is the shipped exe.

Fix:
1. Extend `model-registry.js:122-129` and the test: any `ready` row of any engine needs an `evidence` record; fail the build otherwise. Then either downgrade `webgpu-parakeet-0.6b` to `experimental` until the RTX run is recorded, or record that run.
2. Fill sha256 for the v2 files (the 3.2.3 plan's whole point is verified downloads).
3. Add `shaderF16: 'fp16 variant'` to the whistle-gpu row, like the v2 row.
4. Apply the plan's Redux CPU demotion, with the test updated, or require more than one clip and a WER bound tighter than 0.3 for `ready`.

## Q3. Silent fallbacks that let a test pass while the feature is unused

Verdict: **YES, five.**

1. **parakeet.js falls back from WebGPU to WASM without throwing** (`node_modules/parakeet.js/src/backend.js:7`; MM3-0025 q4 [0.85]). Applies to v2 GPU and Redux GPU. `parakeet-js.ts` reports success without checking the encoder's actual EP (MM3-0025 q5 [0.69]); `sessionInputsProven` is keyed on the requested backend string (`parakeet-js.ts:131`, mine).
2. **parakeet.js sets a `cdn.jsdelivr.net` wasmPaths whenever none is set** (`backend.js:54-61`; MM3-0025 q6 [0.95]). The app sets a local path first, but a failure in `applyOrtWasmPaths` only logs `console.warn` and the load goes on (`inference-worker.ts:66-70`; MM3-0025 q7 [0.71]). On an offline machine that is a hang or a 404, not a clean error.
3. **Whistle GPU**: `encEp` is computed (`whistle-js.ts:151`) and stored in `Built` (`:108`) but `wrap()` (`:166`) never returns it, so nothing downstream can tell the encoder ran on wasm (MM3-0021 q5 [0.40], q6 [0.66], unsure; the no-retry part is clean, q4 [0.05]). There is no session-level EP check, so a bundle that quietly ignores `webgpu` would pass.
4. **Cohere and Fluid Mini**: a GPU row loads successfully on wasm whenever `env.backend` is not webgpu (`cohere.ts:44-45,61`, `fluid-mini.ts:47`; MM3-0024 q4 [0.69], q5 [0.74]); Cohere's decoder defaults to wasm so the row is only half on GPU (MM3-0024 q6 [0.92], and the header comment says so, `cohere.ts:10`).
5. **Persistent host to spawn**: `_tryPersistentHost` returns null on any failure and spawn-per-call runs with only a log line (`engine-manager.js:385-400`, `:655-662`; MM3-0023 q4 [0.89]); the 5-minute cooldown (`persistent-host/index.js:32`, `:106`) keeps a broken host out for the session (MM3-0023 q6 [0.64]). The engine label is the same either way, so UI and tests cannot tell (MM3-0023 q5 [0.11], MM3 says the label is not shared, so low confidence on this; mine: `engine-manager.js:393-396` returns `engine: local-cpu (id)` with no `persistent` flag, even though `r.persistent` exists in the pool's return type).

Fix:
1. After every GPU load, read the real provider from the session (or the adapter and `ort.env.webgpu` state) and return it in `LoadedModel`/metrics. Make the loader fail with a structured error when a `webgpu-*` row ends up on wasm, except by explicit user choice. For parakeet.js, check after load and fail rather than serve the GPU row from WASM.
2. Make `applyOrtWasmPaths` failure fatal for the load, and block `cdn.jsdelivr.net` in the renderer CSP / request filter so any CDN fetch fails loudly in the packaged exe.
3. Add `persistent: true/false` to the result and log line; the smoke test asserts it.
4. Requires: `shaderF16`, `decoderEp` documented in the row (Cohere, Fluid Mini are not in the 3.2.3 ship set per the plan, so keep them `unavailable`).

## Q4. Non-deterministic or environment-specific

Verdict: **YES, mostly in tests (they would not run on a clean machine) and a few shipping risks.**

- Tests depend on home or `/tmp` caches and skip silently (a clean machine passes without ever running a model):
  - `whistle-js.test.mjs:15-16` default pack path `~/.cache/mvp-echo-probes/ort-ab/models/whistle/whistle.pack`; MM3-0021 q8 [0.94].
  - `cohere-ort.test.mjs:15-18` default `/tmp/lane-e/cohere`, onnxruntime-node under `~/.cache/...`; MM3-0024 q7 [0.97], q8 [0.94].
  - `fluid-mini.test.mjs:14` `~/.cache/mvp-echo-probes/fluid-mini`.
  - `cohere-ort.test.mjs:103` pulls `scripts/wine-check.mjs`, Wine-only (mine).
- `onnxruntime-node` is a test-only dependency: it is not in `package.json` (mine), so the "CPU" Cohere path described in `cohere-ort.mjs:3` has no shipped runtime. sherpa-cohere stays a stub (`sherpa-cohere.js:1`).
- CDN imports: the code you ship imports no URL (MM3-0021 q7 [0.31], fine), but parakeet.js's CDN fallback is in the bundle (Q3.2).
- Build: `vite-ort-assets.ts:21` still prefers a nested `parakeet.js/node_modules/onnxruntime-web` over the root copy, while `overrides` now flattens to 1.30.0. If an install ever nests a different version, the build copies the wrong wasm (MM3-0025 q8 [0.66]). Today only the root copy exists (mine: `node_modules/onnxruntime-web` is 1.30.0, no nested one).
- `package.json` has `overrides.onnxruntime-web: 1.30.0` but CI `npm install` is unpinned (no lockfile, per the project notes), so the pin lives in `overrides` only. OK as long as `overrides` stays.
- Persistent host: no absolute or Wine-only paths and it is on by default (MM3-0023 q7 [0.23], q8 [0.20]). The asar path rewrite for the worker file is plausible but untested (q9 [0.41], unsure).

Fix:
1. In CI (`CI` env set) every model-run test must fail, not skip, when its cache is missing; or the cache is fetched by a CI step with sha256 checks.
2. Put the probe caches behind one documented env var and delete the `/tmp/lane-e` default.
3. Make `findOrtPackage` prefer the root copy, or assert the version equals the `overrides` pin.
4. Packaged-exe check on a Windows runner with the network blocked (offline launch), per VERDICT section 4.

## What I did NOT run

- MM3 `view`, `scan`, `drill`, `loop`, `replay` (five `class` calls on known locations only). No drill into the `next:` lines.
- No test, build, install or app launch. No edits outside this file.
- Not covered by MM3: `webgpu-whistle-gpu` fp16 path on a real adapter, `model-selection.js`, the rest of `engine-manager.js`, Redux GPU row evidence (none exists), the `whistle-vendor/*.mjs` files, `deadlines.js`, CSP.
- MM3 answers were read once. MM3-0021 q5/q6, MM3-0022 q5, MM3-0023 q9 were "unsure" (0.30 to 0.70) and are reported as unsure. Consensus was SPLIT on four of five runs; treat MM3's numbers as pointers to the line, and the line citations (mine) as the claim.
- Wave 2 is in flight (Cohere/Redux CPU, Whistle GPU, persistent host, Fluid Mini), so some line numbers will shift. Rerun with `replay` once the lanes land.
