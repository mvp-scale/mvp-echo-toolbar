# WAVE2 STATUS (3.2.3), final. Captain maintains. No commits made.

| lane | what | state | last update |
|---|---|---|---|
| D / D2 | Whistle GPU loader + real EP returned, refusal, stub-ort + SwiftShader real-path tests | LANDED. SwiftShader WER 0 on ref clip; fp16 NOT run; pack not byte-exact | 2026-12-17 |
| E | Cohere ORT loader (CPU WER 0.062; SwiftShader real cohere.ts WER 0); Redux 4-bit CPU probe 0.074 = archive | LANDED; Redux CPU demoted by captain | 2026-12-17 |
| F / F2 | Persistent host (addon), loud fallback state, real-addon test (fails if missing) | LANDED. Linux-native cold 2603 / warm 280 ms | 2026-12-17 |
| G / G2 | Fluid Mini GPU loader, refusal on non-webgpu, stub + real-path tests | LANDED. SwiftShader once: WER 0, silence 0 | 2026-12-17 |
| P | parakeet.js: refuse WASM fallback, local-only ORT wasm paths, findOrtPackage pinned 1.30.0 | LANDED (stub tests); SwiftShader run never produced a result | 2026-12-17 |
| X / Y | Gate fixes (loader names via spec.filenames, fake capture window loader-aware, g-review device setup, test fixtures) | LANDED | 2026-12-17 |
| Captain: registry | Redux GPU, Whistle GPU, Fluid Mini GPU, Cohere GPU rows; Fluid Mini CPU + Cohere CPU unavailable with reasons; Fluid Pro CPU+GPU, Redux CPU, Phonon CPU demoted; v2 GPU sha256 filled, kept ready with maintainer-logs evidence | done | 2026-12-17 |
| Captain: ship-rule test | ready rows need evidence + silence proof + determinism; passes | done (green) | 2026-12-17 |
| Captain: wine-check | silence + determinism recorded, `--native` flag; real run PASS 2/2 | done | 2026-12-17 |
| Captain: CI (separate file) | .github/workflows/ci-checks.yml; app `--smoke-test` flag | written; NOT run on GitHub | 2026-12-17 |
| Captain: lab delta | threads/speech gate/20 s windows evaluated, not applied; determinism+silence applied | decided | 2026-12-17 |
| Captain: gate | 2716 pass / 0 fail, typecheck + build ok | GREEN | 2026-12-17 |
| Captain: app-check | 17 pass / 0 fail (third run; first two failed on fixture rows, fixed) | GREEN | 2026-12-17 |
| Captain: version | 3.2.3 in both package.json | done | 2026-12-17 |
| Captain: MM3 | MM3-0026 gate unsure, route ship 0.95 | done | 2026-12-17 |

## WAVE 3 (2026-12-17), final
| lane | what | state |
|---|---|---|
| rename | `experimental` -> `unproven` everywhere | done |
| H | Redux CPU, Fluid Pro CPU restored to ready; Parakeet v2 CPU (k2 int8 archive) added, ready | done: verify-rows PASS under Wine, evidence stamped |
| I | Fluid Mini CPU and Cohere CPU on ORT-Web WASM in a worker thread | done: ready; verify-rows PASS (Linux Node), PASS inside the packaged app under Wine |
| J | `npm run verify-rows` | done: CPU 7/7 Wine or ORT runner, GPU (software adapter) whistle-gpu, cohere, redux, fluid-mini, v2 PASS; phonon GPU not run |
| K | packaged build + Wine smoke | done: dist/MVP-Echo Toolbar 3.2.3.exe built by `npm run dist`; smoke 9/9 in ELECTRON_RUN_AS_NODE mode (no X server for a GUI start) |
| final | gate 2968/0, verify-rows, wine-check 7/7, app-check 17/17, MM3-0027, MM3-0028 | done |
