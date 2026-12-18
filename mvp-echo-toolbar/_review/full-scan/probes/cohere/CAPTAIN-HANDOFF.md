# Cohere Nano q4 (lane E): handoff

Tags: V = run now, R = cited doc. "CPU" runs are Linux native or ORT-Web wasm in Node (NOT Windows/Wine). "GPU" run is SwiftShader (software WebGPU, no shader-f16): NOT a Windows GPU.

## Model (V, HF API + sha256 of downloaded bytes)
`ryusei-46/cohere-transcribe-2-nano-ONNX` rev `6166e6d4a54f07f5d8a3524961d9edbc5cfc8502`, Apache-2.0 (base: CohereLabs/cohere-transcribe-2.0-nano, Apache-2.0; ONNX export by ryusei-46, Apache-2.0).
The VERDICT's `rjwittams/...-onnx-q4` (292 MB, needs `mel_filters.bin`, 3 external-data files) is NOT used: ryusei's q4 is 3 plain files and the card gives the exact feature recipe.

| file (upstream path) | key | bytes | sha256 |
|---|---|---|---|
| onnx/encoder_q4.onnx | encoderUrl | 240120365 | 4803acde98f29d1bfc04be7771adfd31df9f0a373bc6d03a1499b2233dd4dd7a |
| onnx/decoder_q4.onnx | decoderUrl | 114459183 | 9b299f8bfd8ec28c29074e5f312697d062760ff4f700d5cdb8157b9caf422a8b |
| tokenizer.json | tokenizerUrl | 1816684 | e1d0e811976d86979b8d4320d26b52c626b45588b1d9bb39846613bdb054fee5 |
Total 356,396,232 B. Encoder+decoder are 4-bit MatMulNBits with fp32 activations: **no shader-f16 needed, one variant**.

## Results (counts only)
| path | what ran | WER (ref 18w / a 21w / b 42w = 81 words) | load | speed | silence words |
|---|---|---|---|---|---|
| CPU, ORT CPU EP (onnxruntime-node 1.30.0, Linux) | `cohere-ort.mjs` `createCohere` | **0.062** (0 / 0 / 0.119) | 4.0-4.9 s | RTF 0.08-0.27 (4 thr), 0.09-0.12 (8 thr) | 0 (zeros, noise 0.01, noise 0.001) |
| CPU, ORT-Web 1.30.0 wasm EP in Node (the repo's own onnxruntime-web) | `createCohereWeb` | ref 0 | 6.9 s | ref clip 8.0 s (single thread) | 0 |
| GPU, SwiftShader, ORT-Web 1.30.0 `/webgpu` bundle, core module | encoder `webgpu`, decoder `wasm`; `env.webgpu.device` set | ref 0 | 9.2 s | encode 37.6 s + decode 8.5 s (software adapter, meaningless as speed) | 0 |
| GPU, SwiftShader, **the real `cohere.ts` load()** (esbuild bundle, registry-style http URLs, stub LoaderEnv) | `eps` returned `{encoder:'webgpu', decoder:'wasm'}`; `load()` with backend `wasm` refused (`model-unavailable`) | ref 0 | 23.0 s (incl. fetching 356 MB) | 41.8 s for 6.6 s clip | 0 |
Compare: P18 pooled WER on the same 81 words: Cohere q4 0.062 (matches), 110m 0.160, Whistle 0.185. Long audio: 65 s clip splits into 3 passes of at most 30 s (V).
Not run: file:// origin (page was served over http by the rig), the packaged exe, any real GPU, fp16 (none exists for this export), Windows CPU speed, AMD.

## Finding to know
Digital silence (all zeros) made the model emit words: per-bin normalisation turns constant input into featureless frames. `isSilent()` (no 20 ms block at RMS >= 0.003) returns `''` before the model runs; low noise at 0.001 and 0.01 was also 0 words after the gate. Not a VAD.

## Files I own (new)
`app/stt/adapters/loaders/cohere-ort.mjs` + `.d.mts` (shared core: log-mel, tokenizer, KV-cache loop, 30 s windows, `createCohere` (node), `createCohereWeb` (bytes)), `app/renderer/app/webgpu/loaders/cohere.ts`, `test/cohere-ort.test.mjs` (13 tests, no skips), probes in this dir (`probe.mjs`, `ortweb-wasm.mjs`, `rig/`).
Test models come from `scripts/lib/test-models.mjs` `ensureModel` (sha256-checked, downloads ~356 MB into `~/.cache/mvp-echo-test-models/cpu/cohere-nano`, FAILS if unobtainable; `MVP_COHERE_SEED=<dir with the upstream file layout>` only seeds the cache when hashes match). The test carries a registry-shaped row; keep the registry row's `files` identical.

## Captain: loaders index (GPU)
`app/renderer/app/webgpu/loaders/index.ts`: `import { cohere } from './cohere';` and add `cohere,` to `WEBGPU_LOADERS` (key `cohere`). The old `earshot` stub can stay or go; the row's `loader` must change to `cohere`.

## Captain: registry
### `webgpu-cohere-nano` (GPU): change in place; ready to flip to "ready" only after the maintainer's GPU run; until then use your usual "not run on a real GPU" wording
```json
"loader": "cohere",
"version": "2.0-nano-q4",
"defaultVariant": "q4",
"variants": { "q4": { "files": [
  { "name": "onnx/encoder_q4.onnx", "key": "encoderUrl", "bytes": 240120365, "sha256": "4803acde98f29d1bfc04be7771adfd31df9f0a373bc6d03a1499b2233dd4dd7a" },
  { "name": "onnx/decoder_q4.onnx", "key": "decoderUrl", "bytes": 114459183, "sha256": "9b299f8bfd8ec28c29074e5f312697d062760ff4f700d5cdb8157b9caf422a8b" },
  { "name": "tokenizer.json", "key": "tokenizerUrl", "bytes": 1816684, "sha256": "e1d0e811976d86979b8d4320d26b52c626b45588b1d9bb39846613bdb054fee5" } ] } },
"loaderOptions": {},
"requires": { "backend": "webgpu", "shaderF16": false, "minVramMB": null, "ramMB": null, "sherpaMin": null, "maxSingleSeconds": 30 },
"upstream": { "repo": "ryusei-46/cohere-transcribe-2-nano-ONNX", "revision": "6166e6d4a54f07f5d8a3524961d9edbc5cfc8502" },
"licence": { "spdx": "Apache-2.0", "attribution": "Cohere Transcribe 2.0 Nano by Cohere Labs, licensed Apache-2.0; ONNX q4 export by ryusei-46 (Apache-2.0)", "url": "https://huggingface.co/ryusei-46/cohere-transcribe-2-nano-ONNX", "notice": "Ship the Apache-2.0 licence and NOTICE. The feature front-end follows rjwittams/earshot features.ts (Apache-2.0)." }
```
Note text: "WER 0 on the reference clip through the real loader on a software adapter (SwiftShader, ORT-Web 1.30.0 /webgpu); pooled 81-word CPU WER 0.062. Encoder on webgpu, decoder on wasm (reported by the loader). Never run on a real GPU. Single pass capped at 30 s." Drop the old "Earshot decoder missing" blocker and `blocked`/`blockerSource`. `storeKey` stays `cohere-nano-gpu`.
### `local-cohere-nano` (CPU)
The loader core passes WER on the ORT CPU EP (0.062), but **there is no CPU host for it yet**: CPU loaders are spawn/sherpa-style and the repo has no `onnxruntime-node` (only `onnxruntime-web`). Options for you: (1) leave `unavailable`, new reason "ORT CPU runtime not bundled; the loader itself measured WER 0.062 on ORT CPU (Linux)"; (2) bundle `onnxruntime-node` 1.30.0 (win32-x64 only in the installer) and run `cohere-ort.mjs` `createCohere` inside the persistent host (lane F), as a new `cohere-ort` CPU loader. I did not touch `loaders/index.js`, `package.json` or the host. If you want (2), the row needs the same `variants.q4.files` above with `loader: "cohere-ort"` and `requires.backend: "cpu"`.
