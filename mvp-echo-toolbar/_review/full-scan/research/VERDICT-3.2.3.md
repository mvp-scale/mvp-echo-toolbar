# VERDICT 3.2.3: which model ships on which runtime (2026-12-17)

Tags: **V** = I opened the primary source now (URL or repo path given) · **R** = secondary or self-reported, cited · **A** = assumption or my own arithmetic, not run · **UNKNOWN** = cannot be verified from here. Nothing was built, installed or run. This box has no GPU.

## Bottom line

- **Ship in 3.2.3 (5 rows):** CPU: Parakeet 110M CTC (bundled default) and Whistle. GPU: Parakeet v2 (keep it), **Whistle GPU (new, 18.5 MB)** and **Redux GPU (new, 363 MB)**.
- **One runtime for all GPU rows:** `onnxruntime-web` **1.30.0**, `onnxruntime-web/webgpu` entry (native WebGPU EP), vendored and pinned exactly. It has to pass the A/B in section 2 first.
- **Remove from the picker:** Redux CPU (the k2 int8 archive nearly doubles English WER), Fluid Pro CPU and GPU (too big, slow to load per call, never run on a GPU).
- **Not in 3.2.3:** Fluid Mini and Cohere Nano. Neither has a loader, and nobody has run either on a Windows GPU.
- **Correction:** Whistle on WebGPU is real (V, section 5). The retired `webgpu-whistle` row (`app/stt/model-registry.json:820,853`), `session-handoff-facts.md:21` and `verdict-input-whistle-cohere.md` are wrong on this point.

## 1. Verdict table

| model | CPU | WebGPU | size shipped | blocker (one line) | what proves it (the specific probe) |
|---|---|---|---|---|---|
| **Parakeet 110M CTC** | **YAY** (shipping) | **NAY** | 131.7 MB int8, in the installer (V registry `local-fast`) | Nothing to fix. There is no GPU path (parakeet.js has no CTC decoder, R) and none is needed. It is the least accurate Parakeet (card average 7.50 vs v2 6.05, R `small-webgpu-models.md`) | Already proven: wine-check WER 0, load 4.2 s (V registry evidence) |
| **Parakeet v2** | **NAY** for 3.2.3 | **YAY, keep** (discrete GPU only) | GPU: 1.25 GB (fp16 encoder 1,238,960,452 + int8 decoder 8,998,286 B, V registry) | GPU: large. The only public small export is `Gabriel/...-onnx-webgpu` int4 at 687.7 MB with 0 downloads (V HF API). fp16 gave `bad_alloc` on the Intel iGPU (reported for v3, R lab). CPU: the k2 int8 archive is 482 MB (V, HTTP HEAD), and spawning a process per call would reload about 0.6 GB on every dictation (A; the Redux and Fluid Pro rows take 9.3 s and 9.8 s to load under Wine, V registry) | GPU: native-EP regression A/B on the RTX (same WER as today's JSEP run; compare load ms and RTF). CPU: wait until a persistent engine exists |
| **Fluid Mini** | **NAY** (3.2.3) | **NAY** (3.2.3); first candidate for 3.2.4 | 300.5 MB, mosiah copy rev 4c63803 (V HF API) | No loader. It is 4 graphs (chunked conv frontend, encoder, LSTM decoder, joint) and the only reference is Python `transcribe.py`. sherpa cannot read that layout (A). The only WebGPU evidence is the uploader's run on Apple Chromium: 1.24.3–1.30 worked, 1.25 and 1.28 failed with no reason given, nothing on Windows (R, V card) | Headless: dump `input_features` with transcribe.py, then compare the WebGPU encoder (SwiftShader, 1.30.0) against the WASM original. A JS port must match transcribe.py's WER on the eval set |
| **Fluid Pro** | **NAY** (remove from picker) | **NAY** | CPU 801 MB int8; GPU 2.67 GB fp32 (V registry) | Not small and not quick: 9.8 s load and RTF 1.78 per call under Wine (V registry). The v3-int8 word-drop bug, sherpa-onnx #4509, is still open (V). The only WER is on synthetic TTS (R lab). GPU never run; the encoder alone is 2.59 GB | None cheap. It would need our own 4-bit GPU conversion (A) |
| **Parakeet Redux** (v3-based) | **NAY** (k2 int8 archive) | **YAY** (build in 3.2.3) | 363.4 MB = encoder 343,841,943 (4-bit MatMulNBits) + decoder_joint int8 18,221,404 + preprocessor 1,224,294 + vocab 93,939 B, `mrfakename/parakeet-redux-ONNX` rev 0f1264f (V HF API) | CPU: the archive's own FLEURS table gives English **13.86 % at int8 vs 7.62 % fp32**, worse than v3 int8 at 11.16 % (V `csukuangfj/...-redux-int8` README). GPU: needs the native EP, and we have only run it on SwiftShader (V P10). Weaker in noise than v3: MUSAN 9.04 vs 6.72 (V Moondream card) | Headless: P10 rig on 1.30.0, session + WER on the eval set, and confirm the encoder EP really is `webgpu` (the demo falls back to WASM without saying so, V `worker.js:135-143`). Then the RTX and the XPS: load ms, RTF, 0 words on silence |
| **Cactus Whistle** | **YAY** (shipping) | **YAY** (build in 3.2.3) | CPU 16.9 MB `whistle.cact`. GPU 18.5 MB = `whistle.pack` 17,015,856 + `encoder_fp16.onnx` 1,073,459 (or fp32 526,519) + `decoder.onnx` 423,496 B (V) | The runtime is not the limit; accuracy is. The vendor puts it level with Whisper base (R blog). Our pooled WER is 0.185, the worst of the set (V P18, only 81 words). The maintainer says it is weak with background music (R). GPU: not yet run in our app or on Windows | Headless: (1) `pack.js` rebuilds bytes that match the published `.onnx.data` sha256; (2) WER on the WASM path equals Cactus CPU on the eval set; (3) the fp32 path on SwiftShader at 1.30.0; (4) ms per decoder step on single-thread WASM. Then the RTX and the XPS for the fp16 path |
| **Cohere Nano 2** | **NAY** | **NAY** (3.2.3) | 356 MB q4 (ryusei: encoder 240,120,365 + decoder 114,459,183 + tokenizer 1,816,684 B, V) | CPU: there is no sherpa release after v2.0.4 (2026-12-09, V GitHub releases), and the Cohere runtime merged after it (V registry, PR 4481). GPU: no JS loader (log-mel with pre-emphasis, KV-cache decoder loop). The card's accuracy numbers are from ORT CPU and nobody has run it on WebGPU (V card) | CPU: a sherpa release that includes PR 4481, then wine-check. GPU: write the loader, then session + WER on SwiftShader, then the RTX |

## 2. ORT-Web: one version, and the A/B that gates it

**Decision: `onnxruntime-web@1.30.0`, imported through `onnxruntime-web/webgpu` (native WebGPU EP, Asyncify build). One copy for every GPU row, v2 included. Exact pin with `overrides`, files vendored, no CDN.**

Why 1.30.0 and not 1.31.1:
- **Every outside run of the rows we ship used 1.30.0.** The Whistle Space and the Redux Space both import `https://cdn.jsdelivr.net/npm/onnxruntime-web@1.30.0/dist/ort.webgpu.min.mjs` (V `worker.js` in both). Discourse PR #2 moved to 1.30.0 native and was merged 2026-10-13; it was tested on an RTX 5090 in headed Chromium with no shader-f16, and the JFK clip came out exact (V https://github.com/discourse/discourse_voice_assets/pull/2). The Fluid Mini uploader lists 1.30 as working (R). The only run on 1.31.1 is ours, on SwiftShader (V `all-models-plan.md` P10).
- **The silent-zero bug (ORT #33755, V):** SkipLayerNormalization returns zeros, with no error, for any tensor larger than `maxStorageBufferBindingSize`. It is present in 1.31.1. The fix (PR #33760) merged 2026-10-31, after 1.31.1 was published on 2026-10-26 (V npm `time`), so no stable release has it. The same report says LayerNormalization had this bug in 1.31.0-dev and is fixed in 1.31.1 (V). 1.30.0 is older, so assume it has both bugs (A). Neither version is clean, so the fix is the same for both: **cap every GPU single pass at 30 s.** This matches Whistle's vendor limit (R) and the Redux demo's split (V `app.js`/README). My arithmetic (A): Parakeet's first subsampling conv output is about 188 MiB at 60 s, above the 128 MiB default, and about 94 MiB at 30 s. Also log `adapter.limits.maxStorageBufferBindingSize`.
- **A 1.30.0 quirk to code around:** "concurrent creation across EPs stalls in ort-web 1.30" (V comment, Whistle `worker.js`). Create sessions one at a time. Asyncify builds also need one `run()` at a time per session (R `webgpu-shrink-and-runtime.md`).
- **Wiring changes:** `ORT_WASM_FILES` (`app/renderer/app/webgpu/ort-wasm.ts:21`) changes from `.jsep.*` to `ort-wasm-simd-threaded.asyncify.{mjs,wasm}` (1.30.0: 53,057 B and 26,781,914 B, V jsDelivr). `ortAlias` points at the package's `/webgpu` entry. An `overrides` pin holds parakeet.js's nested copy at 1.30.0 (Discourse did the same, V PR). `test/ort-assets.test.mjs` follows.

A/B plan:
- **Arms.** A = 1.30.0 `/webgpu` (the target). B = 1.31.1 `/webgpu`. C = 1.24.1 JSEP (today's build; the control, for v2 only, plus Whistle as a fallback).
- **Stage 1, headless on this box.** Use the P10 rig (Electron 43 + SwiftShader; rebuild it from `all-models-plan.md` P10, because `/tmp` is gone). Per arm:
  - Redux: full run.
  - Whistle: fp32 path; also run it on arm C.
  - v2: only the int8 decoder session on the WASM EP inside the reduced `/webgpu` bundle. This is the main regression risk (V design doc via `webgpu-shrink-and-runtime.md` §1.4). SwiftShader has no shader-f16, so the v2 fp16 encoder cannot be checked here.
  - Pass means: the session is created on the EP we asked for, WER equals the CPU/WASM reference on the eval set, and a silence clip gives 0 words.
- **Stage 2, his PCs, one sitting with `--gpu-lab`.** Machines: the RTX Ampere, then the XPS on its Intel UHD 630 and again on the GTX 1650 (switch with the Windows per-app GPU setting). v2 on arms A and C; Redux and Whistle (fp16 path) on arm A. Log: adapter, `shader-f16`, `maxBufferSize`, `maxStorageBufferBindingSize`, load ms, RTF, WER, words on silence, `device.lost`.
- **Rule.** Ship A if every row passes on A. Use B only if a row fails on A and passes on B. If v2 regresses on both A and B, do not bump in 3.2.3: v2 stays on 1.24.1 JSEP, Redux GPU waits, and Whistle GPU ships only if it passed on arm C.

## 3. What 3.2.3 can honestly ship, and build order

Ship set:
- CPU: 110M CTC (bundled default), Whistle.
- GPU: v2 (kept), Whistle (new), Redux (new).
- Set to unavailable with a reason: Redux CPU, Fluid Pro CPU, Fluid Pro GPU.
- Not added: Fluid Mini, Cohere (both stay unavailable).

Build order (each step has to pass before the next):
1. **ORT swap to 1.30.0 `/webgpu`** (alias, `overrides`, asyncify file names, asset test), then stage 1.
2. **Redux GPU row.** Registry only: the 4 files above, with sizes and sha256 from the HF API at rev 0f1264f. Credit Moondream, eschmidbauer (the export) and mrfakename (the int8 decoder), all CC-BY-4.0 (V cards). parakeet.js already loads this layout (V P5, P10). Single pass capped at 30 s.
3. **Whistle GPU loader.** Port the Apache-2.0 JS into `app/renderer/app/webgpu/loaders/whistle-js.ts`, which is a stub today (V); section 5 lists what the port needs. Add it as a new registry row: rows are never deleted, and `webgpu-whistle` stays retired.
4. **Demotions** in the registry: Redux CPU (cite the archive's WER table), Fluid Pro CPU and GPU.
5. **Test build 3.2.3**, then stage 2 on his PCs. Any row that fails stage 2 goes back to unavailable, with the measured reason, before release.

## 4. What is still unproven and cannot be proven on a headless Linux box

- **Any real-GPU number on Windows D3D12:** load ms, RTF, VRAM or shared-RAM use, device loss, TDR, sleep and resume.
- **fp16 correctness** for Whistle's `encoder_fp16` and for v2 fp16 on the native EP. SwiftShader has no shader-f16.
- **The packaged exe:** whether shader-f16 and the D3D12 DXC DLLs (`dxcompiler.dll`, `dxil.dll`) actually sit next to it (R `webgpu-shrink-and-runtime.md`, Electron PR #48342).
- **Which adapter Electron picks** on the hybrid XPS (Intel or GTX 1650).
- **Intel iGPU memory:** the lab saw +3.14 GB and a tab crash, plus fp16 `bad_alloc` (R lab). Whether the 363 MB Redux row fits is UNKNOWN.
- **AMD:** no evidence for any row, and none of his PCs has an AMD GPU. **"Any Windows PC" cannot be claimed for AMD** until a third machine runs stage 2.
- **Real Windows CPU speed** of the sherpa and Cactus rows. We only have Wine numbers.
- **The maintainer's Whistle Space run:** whether it ran on WebGPU or fell back to WASM. The Space reports `encEp`/`prec` in its info output (V `worker.js`), so the run has to be read, not assumed.

What *can* be proven here before his sitting: all of stage 1, the pack byte-exactness, WASM decoder ms per step, Whistle WER on the WASM path vs Cactus, an offline launch (no CDN), and the largest tensor per row against 128 MiB.

## 5. Whistle on WebGPU: what the source says, and what the port needs

Sources (V): https://huggingface.co/spaces/mrfakename/whistle-webgpu (rev f3367b2: `worker.js`, `whistle.js`, `backend.js`, `pack.js`, README) and https://huggingface.co/mrfakename/whistle-ONNX (rev 14fc92c, Apache-2.0, base `Cactus-Compute/whistle`).
- The two repos hold the same files. The graph and pack LFS sha256 values are identical: pack `1edf33dc…`, `encoder_fp16.onnx` `9a98be96…`, `encoder.onnx` `feda0a91…`, `decoder.onnx` `d2309759…`. The three JS files are byte-identical (V, sha256 compared). Pin the model repo.
- **Runtime.** `import * as ort from '…/onnxruntime-web@1.30.0/dist/ort.webgpu.min.mjs'`. `wasmPaths` is the same CDN folder. `numThreads` is `min(4, cores)` only when `crossOriginIsolated`, else 1 (V).
- **Execution providers.** The encoder runs on `webgpu`, using the fp16 graph only when the adapter has `shader-f16` and the fp32 graph otherwise. The decoder runs on `wasm` in fp32, "faster for single-token steps". Settings: `graphOptimizationLevel:'all'` and `externalData:[{path:'<name>.onnx.data', data:Uint8Array}]` built from the pack (V).
- **Pack.** A `WPK1` header with a JSON manifest. It holds the 2/3/4-bit Hadamard-rotated codebook weights from `whistle.cact`, the tokenizer, an 80-bin mel filterbank (257×80 f32) and the engram tables. `buildModelData` expands them in JS into the `.onnx.data` bytes; the card says this is byte-exact for fp32 (V). Expanded in memory: about 36 MB for the fp16 encoder and 73 MB for the fp32 decoder (V `.data` sizes).
- **Features** (V `whistle.js`):
  - Input: 16 kHz mono Float32.
  - Gain: scale so the 99th-percentile RMS of 20 ms blocks is 0.1.
  - STFT: n_fft 512, Hann window 400, hop 160, centred.
  - 80 mel bins from the pack's filterbank, then `log(x + 2^-24)`.
  - Mean/std normalisation per mel bin over the utterance.
  - Encoder input: `mel` [T,80].
- **Graphs** (V card + `backend.js`).
  - Encoder: in `mel` [T,80]; out `cross_k` [8,8,S,48] and `cross_v` [8,8,S,64].
  - Decoder step, inputs: `token` and `pos` (int64 [1]), `efeat` [2,4,512] (engram n-gram hash lookup, computed on the host), `prev` [8,2,608], `past_k`/`past_v` (a growing KV cache), `cross_k`/`cross_v`.
  - Decoder step, outputs: `logits` [8199], `prev_out`, `present_k`/`present_v`, `xattn`.
- **Decode.**
  - Greedy, BOS 2, EOS 1.
  - Step 0 picks one of 7 languages unless a language is passed. Pass `en`.
  - Token cap: `min(320, 16 + 12 per second)`.
  - The vendor gives one pass up to 30 s, windowed beyond that, with a 320-token cap (R blog).
- **Port to our loader contract** (`loaders/types.ts`, V; the steps are A):
  1. `whistle-js.ts` implements `load(spec, env)`, which returns `transcribe(audio, sampleRate)`. Resample to 16 kHz. Reuse `pack.js`, `whistle.js` and `backend.js` almost unchanged, and keep the Apache-2.0 notice.
  2. Replace the CDN import with our aliased `onnxruntime-web` and set `wasmPaths` from `ortWasmPaths()`. Replace the Cache API and range downloads with `spec.urls` from the loopback model server.
  3. Registry row: the pack, the encoder (fp16 and fp32 variants) and `decoder.onnx`, with the sizes and sha256 above. The existing fp16 verdict and session proof pick the encoder variant. The decoder is always fp32 on WASM.
  4. Chunk plan: windows of at most 30 s for this row (our recorded single pass is 60 s).
  5. Create sessions one after another. Warm up once (the Space uses 1.5 s of low noise and 4 tokens). Dispose the `cross_k`/`cross_v` GPU tensors on reset. Start the device-loss watch before creating sessions.
  6. Drop keyword biasing and DTW timestamps; we do not need them.
  7. The WASM decoder runs on one thread (`file://`, no cross-origin isolation). Measure ms per step, because 320 steps is the worst case per window.

## 6. Conflicts resolved

- **Redux size.** Three numbers, three different files:
  - 190 MB is Discourse's own 2-bit export. It is named in their PR (V), and no such file is on HF (V, model search; no `discourse` author).
  - 178 MB is Moondream's ternary safetensors for Photon, which ORT cannot load (V card).
  - 343.8 MB is the only public ORT-Web encoder: 4-bit MatMulNBits "that reproduce the -1/0/+1 values exactly" (V eschmidbauer card).
  - The lab's "packed 213,319,296" matches no file I opened (UNKNOWN).
- **Redux base model.** It is v3: "A 1.58-bit version of parakeet-tdt-0.6b-v3. Same architecture" (V Moondream card). mrfakename's "149M" contradicts this and the file sizes; 344 MB at 4 bits is about 0.6B weights (A).
- **ORT versions.** npm `latest` is 1.31.1 (published 2026-10-26). 1.30.0 was published 2026-09-14. `dev` is 1.33.0-dev.20261112 (V https://registry.npmjs.org/onnxruntime-web). #33755 is closed and its fix is in no stable release (V).
- **Discourse PR #2.** It was merged, not just proposed (V, `merged_at` 2026-10-13). Whether their follow-up plugin PR shipped is UNKNOWN.
- **Cohere tokenizer.** The ryusei repo has `tokenizer.json` (1,816,684 B) (V), so that gap in `verdict-input-whistle-cohere.md` is closed.
- **Haiku inputs I checked and found correct:** the Fluid Mini card claims, the Fluid Pro file sizes, the Redux ONNX file sizes, the ryusei q4/int8 split, the #33755 details.
