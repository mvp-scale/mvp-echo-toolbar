# Verdict input: Parakeet v2, 110M CTC, Redux on WebGPU (2026-12-17)

Tags: V = opened primary source now (URL/path given) · R = secondary, cited · A = assumption · UNKNOWN = could not verify.
Nothing built, installed or run. No GPU on this box. Context7 has no onnxruntime-web library entry (only demucs-web/DeepWiki), so ORT facts come from the repo docs and the Discourse PR, not Context7.

## Bottom line
YAY-conditional for **Redux only** (native WebGPU EP, ~362 MB total). NAY for v2 (too big, no verified small export). NAY for 110M CTC on WebGPU (no runtime path, no export checked).

## 1. Parakeet TDT 0.6B v2 (`nvidia/parakeet-tdt-0.6b-v2`)
- Files: `parakeet-tdt-0.6b-v2.nemo` 2,472,222,720 B fp32 (V, https://huggingface.co/api/models/nvidia/parakeet-tdt-0.6b-v2). ONNX fp16 encoder 1,238,960,452 B + decoder ~9 MB (V, registry `webgpu-parakeet-0.6b`, app/stt/model-registry.json). int8 encoder 652,184,014 B (V, lab doc, A1 header). 4-bit v2 export: UNKNOWN.
- License: CC-BY-4.0 (V, HF card).
- WebGPU: fp16 encoder runs on the maintainer's RTX Ampere with ORT-web 1.24.1 JSEP via parakeet.js hybrid (V, registry status `ready`, "real dictations in logs"; our claim, not lab). Int8 encoder on GPU: UNKNOWN/likely fails (lab says "untested"; JSEP rejects int8 MatMulNBits for Fluid, V P11).
- parakeet.js: supports v2 (`ysdede/parakeet-tdt-0.6b-v2-onnx`) and v3 (`src/models.js:45-58`, V, node_modules/parakeet.js 1.4.4). Pins onnxruntime-web 1.24.1 (V, package.json deps). No WebGPU-native path in the wrapper; `backend.js:16-65` uses `ort` default import.
- Smallest config keeping quality: UNKNOWN (no verified small v2 WebGPU export). Lab CPU WER v2 int8 1.71% on 96 clips (V, lab A1 §E).
- Blocker (one line): no verified small (<=400 MB) WebGPU export of v2; the proven one is 1.25 GB fp16.

## 2. Parakeet 110M CTC (`nvidia/parakeet-tdt_ctc-110m`)
- Files: `parakeet-tdt_ctc-110m.nemo` 459,243,520 B fp32 (V, HF API). Bundled CPU build is sherpa-nemo-ctc int8 (V, app/stt/model-registry.json line 14-23, `110m-ctc-int8`).
- License: CC-BY-4.0 (V, HF card).
- WebGPU: UNKNOWN. No ONNX export checked; no WebGPU run anywhere in our docs.
- ORT-web quantizations: UNKNOWN.
- parakeet.js: NOT supported. Only v2 and v3 TDT keys exist (V, `models.js`). No CTC code path in `src/` (grep for "ctc" in `src/` empty, V).
- Quality: HF card greedy WER reported on leaderboard (V, HF card); CPU via sherpa is our working path (V, session-handoff-facts.md line 20; Wine check WER 0 on 6.6 s clip).
- Smallest config: UNKNOWN for WebGPU. CPU int8 bundle is already small.
- Blocker (one line): parakeet.js has no CTC decoder, and no ONNX/WebGPU export for it has been found or run.

## 3. Parakeet Redux (`moondream/parakeet-redux`, ONNX `mrfakename/parakeet-redux-ONNX`)
- Architecture: a ternary/1.58-bit fine-tune of `parakeet-tdt-0.6b-v3` (V, https://huggingface.co/moondream/parakeet-redux card: "A 1.58-bit version of parakeet-tdt-0.6b-v3 . Same architecture"). **It is v3-based, not v2.** Tokenizer and 25 languages (V, Discourse PR text).
- Files (V, HF API):
  - moondream/parakeet-redux: `model.safetensors` 177,774,490 B (card: "ternary, 178 MB"), tokenizer 1,159,960 B.
  - mrfakename/parakeet-redux-ONNX (V): `encoder-model.onnx` 343,841,943 B; `decoder_joint-model.int8.onnx` 18,221,404 B; `decoder_joint-model.onnx` fp32 72,552,270 B; `preprocessor.onnx` 1,224,294 B; `vad-model.onnx` 18,300,687 B.
  - eschmidbauer/parakeet-redux-onnx has the same file sizes (V).
  - sherpa CPU int8 archive `sherpa-onnx-nemo-parakeet-tdt-0.6b-redux-int8.tar.bz2` 327,703,955 B (V, registry line 493-559).
- License: CC-BY-4.0 for all of the above (V, HF cards).
- Quantization in the ONNX encoder: `encoder-model.onnx` contains **MatMulNBits** (193 occurrences in the first 30 MB, V, ranged download). Not Q-DQ int8. Bit width (2 or 4) UNKNOWN from this read.
- ORT-web source claim (quoted, V, https://github.com/discourse/discourse_voice_assets/pull/2): "The JSEP backend in 1.24.1 can't run these encoders. It rejects 2-bit MatMulNBits ("Only 4b quantization is supported"), and its Conv kernel fails on the 4-bit Redux export. The native EP (`onnxruntime-web/webgpu`) runs all of them." Stated version: ORT-web **1.30.0** native (not 1.31.1). The PR lists Ultra 4-bit 393 MB and Redux 2-bit 190 MB, RTX 5090 headed Chromium, no shader-f16. Timings only; **no WER in the PR**.
- **Conflict:** PR says Redux is 190 MB 2-bit; HF card says ternary 178 MB safetensors; the ONNX encoder we have is 343.8 MB. The 190 MB figure does not match any file we opened. Treat 190 MB as R (unverified).
- Our own evidence (from repo research docs, V repo, not re-run today): P10 native `ort.webgpu.bundle.min.mjs` 1.31.1 WER 0, RTF 68 on SwiftShader; JSEP 1.24.1 and 1.31.1 both fail `[Conv] FILTER_IN_CHANNEL should be equal to DATA_CHANNEL` (`_review/full-scan/research/webgpu-shrink-and-runtime.md` lines 20). P18 Redux 4-bit WER 0.062 pooled (same doc, line 44). Redux int8 decoder WER on card: en 4.63, MLS 6.08 (V, ONNX card).
- parakeet.js: no Redux key; loads via custom paths/repo. Pins onnxruntime-web 1.24.1; needs an `overrides` pin to native (`webgpu-shrink-and-runtime.md` line 30; Discourse did it with a workspace override, V PR text).
- Smallest configuration keeping quality: encoder MatMulNBits (343.8 MB) + int8 decoder (18.2 MB) = **~362 MB**, hybrid (encoder GPU, decoder WASM). Preprocessor 1.2 MB, VAD 18 MB extra. Quality on GPU: UNKNOWN beyond our P18/P10 numbers (SwiftShader, not a real GPU).
- Blocker (one line): needs ORT-web native WebGPU EP (1.30+, we would pin 1.31.1 via `onnxruntime-web/webgpu`), which has not been run on a real GPU or on Windows here; the 1.31.1 silent-zero SkipLayerNormalization bug above `maxStorageBufferBindingSize` (https://github.com/microsoft/onnxruntime/issues/33755, V) needs the device-limits workaround.

## Confidence and next probe
- Redux on native EP runs (encoder loads, Conv passes): **medium-high** (Discourse + our P10 agree, different GPUs). Quality on real GPU: **low-medium** (no real-GPU WER).
- Next cheap check: confirm the 2-bit vs 4-bit bit width of `encoder-model.onnx` (read MatMulNBits `bits` attribute from the 343.8 MB file) and resolve the 190 MB vs 343.8 MB conflict. Then A/B on the user's RTX PC per row.

## Verdict table

| model | CPU | WebGPU | blocker (one line) | confidence |
|---|---|---|---|---|
| Parakeet TDT 0.6B v2 | YES (sherpa/lab int8, V) | Partial: fp16 1.25 GB proven on RTX Ampere (JSEP 1.24.1, V repo); no small export | Too big; no verified <=400 MB WebGPU export | high (size), medium (proof) |
| Parakeet 110M CTC | YES (bundled sherpa int8, V) | UNKNOWN | parakeet.js has no CTC path; no ONNX/WebGPU export found | low |
| Parakeet Redux (v3-based) | YES (sherpa int8 327.7 MB, V) | Likely YES on native EP (MatMulNBits encoder 343.8 MB + int8 decoder 18.2 MB, V files; Conv passes on native, V P10) | Needs ORT-web native EP (1.30+/1.31.1) not yet run on a real GPU; 190 MB vs 344 MB size conflict unresolved | medium-high (runs), low-medium (quality) |

## Sources
- https://github.com/discourse/discourse_voice_assets/pull/2 (V)
- https://huggingface.co/mrfakename/parakeet-redux-ONNX (V, files via /api/models)
- https://huggingface.co/moondream/parakeet-redux (V)
- https://huggingface.co/nvidia/parakeet-tdt_ctc-110m (V)
- https://huggingface.co/nvidia/parakeet-tdt-0.6b-v2 (V)
- https://registry.npmjs.org/parakeet.js (V, latest 1.4.4, dep onnxruntime-web 1.24.1, MIT)
- https://github.com/microsoft/onnxruntime/issues/33755 (V)
- Repo: app/stt/model-registry.json; _review/full-scan/research/webgpu-shrink-and-runtime.md; lab-to-webgpu-transfer.md; session-handoff-facts.md; node_modules/parakeet.js/src/models.js
