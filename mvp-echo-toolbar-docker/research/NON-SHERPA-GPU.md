# Non-sherpa GPU paths: Cohere Nano, Whistle, Fluid Mini, Nemotron

Date 2026-12-21. Research only; nothing was run on a GPU. Tags: [V] verified (read or measured by me, source named), [U] unknown (only a GPU run or a later check settles it), [L] lab result from the toolbar's own probes.
Toolbar paths below are under `mvp-echo-toolbar/` (the inner project). Lab handoffs: `_review/full-scan/probes/{cohere,fluid-mini,whistle-gpu}/CAPTAIN-HANDOFF.md`.

## Bottom line

1. Fluid Mini: easiest. Upstream ships a Python script with `--provider cuda`. Use the ORIGINAL repo, not the WebGPU copy the toolbar pins.
2. Cohere Nano: ORT port is about 120 lines and already proven on CPU; the official transformers path is a 20-line alternative.
3. Whistle: ORT only (no GPU path upstream). Tiny model; the gain from a GPU is small. Port is the largest of the three ORT ports (engram and pack code).
4. Nemotron: official transformers path is quickest to a working GPU row; an ORT port is the follow-up if we want parity with the toolbar or streaming.

All four graphs use only standard ONNX ops plus `com.microsoft::MatMulNBits` (and LSTM, LayerNormalization). No GroupQueryAttention, no GatherBlockQuantized, no fp16-only ops. Every op is listed for the CUDA provider in ORT's kernel table [V] (OperatorKernels.md, main branch, CUDA section, fetched today; not pinned to a release).

## Shared facts for option (a), ORT on CUDA

| Fact | Detail | Tag |
|---|---|---|
| PyPI | `onnxruntime-gpu` latest 1.32.0 (also 1.31.x, 1.30.0). Since 1.27 the default wheel is built for CUDA 13; CUDA 12.8 builds are separate. Needs cuDNN 9. | [V] ORT CUDA EP docs (Context7), `pip index` |
| Base image | Pick CUDA 13 or 12.8 on purpose; mismatch gives "CUDAExecutionProvider missing" and a silent CPU run. Check `sess.get_providers()` at startup and fail loudly. | [V] |
| 3090 | Ampere, SM86. MatMulNBits CUDA kernels cover bits 2, 4, 8; block sizes 16 to 256; zero points may be float or uint8 (CUDA kernel table, line for MatMulNBits: T1 bf16/fp32/fp16, T3 bf16/fp32/fp16/uint8). | [V] kernel table + `contrib_ops/cuda/matmul_nbits.md` |
| 2-bit | CUDA fast path needs block_size 64 or 128 and N a multiple of 128; otherwise a slower generic path (still GPU). Only Fluid uses 2-bit. | [V] doc, [U] which layers hit it |
| CPU fallback | ORT puts Shape/Gather/Constant-heavy subgraphs on CPU and adds Memcpy nodes. Whistle and Cohere graphs are full of them. Slow, not wrong. Log node placement on the first GPU run (`log_severity_level=0`). | [U] |
| Dev box | `onnxruntime` 1.23.2 (CPU) is installed system-wide, no `onnx` package. Use a venv with ORT >= 1.30 so 2-bit MatMulNBits is certain on CPU. | [V] box check, [U] 1.23.2 2-bit CPU |
| Empty KV | Cohere starts with `past_k` shaped [1,4,0,128]. Zero-length inputs on CUDA EP are not proven. | [U] |

Graph op summary (my parser over the real files; Cohere is a prefix read of the node list, so counts there are approximate):

| Graph | Ops of note | Weights |
|---|---|---|
| Cohere encoder q4 | 299 MatMulNBits, Conv 29, Softmax 24, LogSoftmax 1 | inline in .onnx |
| Cohere decoder q4 | 37 MatMulNBits, Softmax 8, explicit KV Concat | inline |
| Fluid encoder | 264 MatMulNBits, LayerNorm 120, Conv 24, Sigmoid 96 | `.onnx.data` 253 MB |
| Fluid decoder / joint | LSTM x2 / Gemm x2, fp16 weights with Cast | inline |
| Whistle enc / dec | ReduceLogSumExp 304 / 320, Gather ~570 / 410, Constant 1384 / 1112 | `.onnx.data` 72 / 73 MB |
| Nemotron encoder q4 | 217 MatMulNBits, LayerNorm 144, Conv 77, Pad 51 | `.q4.data` 638 MB |

## 1. Cohere Transcribe 2 Nano

| Item | Value | Tag |
|---|---|---|
| Registry rows | `local-cohere-nano` (model-registry.json:272, loader `cohere-ort`, CPU, status ready); `webgpu-cohere-nano` (:388, loader `cohere`, unproven) | [V] |
| Upstream | `ryusei-46/cohere-transcribe-2-nano-ONNX` rev `6166e6d4a54f07f5d8a3524961d9edbc5cfc8502`, Apache-2.0. Base `CohereLabs/cohere-transcribe-2.0-nano` rev `d99838e2` (HF API today), Apache-2.0 | [V] HF API |
| Files (q4) | `onnx/encoder_q4.onnx` 240,120,365 B sha `4803acde...dd7a`; `onnx/decoder_q4.onnx` 114,459,183 B sha `9b299f8b...2a8b`; `tokenizer.json` 1,816,684 B sha `e1d0e811...fee5`. Total 356 MB. Full hashes at registry :315-:340 (CPU row), :433-:455 (GPU row) | [V] |
| Other builds | `encoder_int8h.onnx` 341 MB + `decoder_int8.onnx` 93 MB (WASM build). No fp32/fp16 ONNX is published. | [V] |
| Quantisation | 4-bit MatMulNBits, block 32, symmetric, fp32 activations. Plain files, no external data | [V] card |
| Limits | CPU row `singlePassMaxS` 34 (:285); GPU row 30 / `chunkS` 26 (:402). Card says 35 s. Loader caps 30 s because of ORT issue #33755 (silent zeros on large tensors, seen on WebGPU) (`cohere-ort.mjs:19`) | [V] |
| Evidence | CPU row verify-rows: WER 0 on the 6.6 s clip, 0 silence words, rtf 0.98 on ORT-Web WASM. Lab native ORT CPU: pooled WER 0.062 on 81 words, rtf 0.08 to 0.27 (4 threads), load 4 to 5 s. GPU row only SwiftShader (software), so no GPU speed exists. Registry ratings: CPU 1.95% / 6.55 s, GPU 2.31% / 32 s (provenance of these two numbers not recorded) | [V]/[L]/[U] |
| Card WER | Open ASR 5.77 (9 sets); FLEURS en q4 5.4 vs 5.3 fp32 | [V] cards |

Toolbar decode pipeline (all in `app/stt/adapters/loaders/cohere-ort.mjs`, 274 lines; WebGPU wrapper `app/renderer/app/webgpu/loaders/cohere.ts`):
- Features are computed in JS, not in the ONNX: pre-emphasis 0.97, n_fft 512, symmetric Hann 400 centred in 512, hop 160, Slaney 128 mels, `log(x+2^-24)`, per-bin mean and unbiased-std normalisation, eps 1e-5 (`:98-121`, mel bank `:27-41`). Input to the encoder is `input_features` [1,T,128].
- Encoder returns `cross_k_0..3`, `cross_v_0..3` [1,8,S,128] plus a timestamp head we ignore (`:228-233`).
- Decoder: greedy AED with explicit KV cache. Prompt ids `▁ <|startofcontext|> <|startoftranscript|> <|pnc|> <|verbatim|> <|en|>`; each step feeds `input_ids`, `past_k_i`, `past_v_i`, cross tensors; takes `present_*` back; stop on `<|endoftext|>`; max tokens `min(480, 10/s + 24)` (`:143-190`, `:235`).
- Tokenizer is decode only: HF `tokenizer.json` vocab, byte tokens `<0xNN>`, `▁` to space (`:124-163`).
- A digital-silence gate (`isSilent`, no 20 ms block at RMS >= 0.003, `:210`) is required: all-zero input made the model invent words [L].
- Python port: about 120 lines with numpy (`np.fft.rfft` replaces the 45-line FFT; our server cuts windows, so `planWindows` can go). Needs `tokenizers` or a 20-line vocab reader.

Server GPU options:

| Rank | Path | Notes | Tag |
|---|---|---|---|
| a | Same q4 files on CUDA EP, loop ported | Proven on CPU. All ops have CUDA kernels. 4-bit with fp32 activations is a supported MatMulNBits type. | [V] kernels, [U] speed |
| b | `transformers>=5.27.0` (Python 3.11+): `AutoModelForSpeechSeq2Seq` + `processor.apply_transcription_request(audio, language="en")`, fp16/bf16 on the 3090, `generate()` | Official, exact original weights, ~20 lines, splits >35 s itself. Needs torch (large image). 5.27.1 is on PyPI. | [V] card, `pip index` |
| c | sherpa-onnx | No released sherpa runs it (registry note, :361). Out of scope here. | [V] |

Licence: Apache-2.0 for model and export. Ship licence + NOTICE. No restriction on server use. [V]

Recommendation: path (a) first (S/M, about M with tests) because the loop is already tested in JS and one ORT image serves three models; add (b) as an optional `cohere-hf` engine only if you want a full-precision A/B (S).
Riskiest unknown for a GPU run: CUDA EP behaviour with the empty initial KV tensors and the many Shape/Constant nodes (speed per decode step, and whether any node silently falls back), plus text equal to the CPU output.

## 2. Cactus Whistle

| Item | Value | Tag |
|---|---|---|
| Registry rows | `local-whistle` (:1141, loader `cactus`, runs `whistle.cact` in the bundled Cactus exe, CPU, ready); `webgpu-whistle` (:1241, retired); `webgpu-whistle-gpu` (:1285, loader `whistle-js`, unproven, default variant fp32) | [V] |
| Upstream (GPU row) | `mrfakename/whistle-ONNX` rev `14fc92cb09ad5c271fe9a4ec4be70274790050d2`, Apache-2.0, built on `Cactus-Compute/whistle` rev `88cb00ee`, Apache-2.0 | [V] HF API |
| Files fp32 | `whistle.pack` 17,015,856 B sha `1edf33dc...79d0`; `onnx/encoder.onnx` 526,519 B sha `feda0a91...0ae4`; `onnx/decoder.onnx` 423,496 B sha `d2309759...3a75` | [V] |
| The toolbar skips these | `onnx/encoder.onnx.data` 72,119,172 B sha `8fd06fd50ef2972808ec1a15e206a2b9fd2a73e3a2f9c1fa3f137b163c4f332f`; `onnx/decoder.onnx.data` 73,005,472 B sha `222af8eda1e19756d38bbd5edd469630ffa67a4dd4ea4df6526e001bc032415d`. The loader rebuilds them from the pack in memory (`pack.mjs:115`). The server can just download them. The lab found the pack rebuild is not byte-exact vs the published data (rounding only); WER identical | [V] |
| fp16 | `encoder_fp16.onnx` (+36 MB data) exists; never run (no shader-f16 on the lab box). A 3090 has fp16, but fp32 is only 72 MB: use fp32 | [V]/[U] |
| Limits | No `recorded` block. Loader caps passes at 30 s (`whistle-js.ts:25`); 42 s clip = 2 windows, WER 0.210 over 81 words [L] | [V] |
| Evidence | CPU row verify-rows: WER 0, rtf 0.54 (Cactus exe under Wine). Lab ORT-Web WASM: pooled WER 0.160 (ref 0, a 0.095, b 0.262), rtf 0.11 to 0.17, decoder 15 to 30 ms/step. GPU: SwiftShader only. Ratings: CPU 4.35% / 5.53 s, GPU 6.74% / 14 s (provenance not recorded) | [V]/[L]/[U] |

Toolbar decode pipeline (vendored from the upstream repo's `js/`, `app/renderer/app/webgpu/loaders/whistle-vendor/`, 4 files, Apache-2.0 NOTICE kept):
- Everything outside the two graphs is host code: gain to 99th-percentile 20 ms RMS = 0.1, 80-mel log features, per-bin normalisation (`whistle.mjs:32-59`); mel filterbank, tokenizer, engram tables come from `whistle.pack` (format `WPK1`, JSON manifest, 2/3/4-bit codebook rows with a Hadamard transform: `pack.mjs:34-110`).
- Encoder: `mel` [T,80] to `cross_k` [8,8,S,48], `cross_v` [8,8,S,64].
- Decoder step: `token`, `pos`, `efeat` [2,4,512] (engram hash of the last tokens, host side, `whistle.mjs:106-143`), `prev` [8,2,608], `past_k`, `past_v`, cross tensors; returns `logits` [8199], new state, `xattn`. Greedy, language id from the first step's logits, EOS 1 (`whistle.mjs:219-258`, backend `backend.mjs`).
- Tokenizer decode: SentencePiece pieces + byte fallback (`:62-82`). Keyword bias and DTW timestamps exist but we do not need them.
- A silence gate on the 99th-percentile block RMS < 1e-3 is required (`whistle-js.ts:50`): the gain rescale turns hiss into speech [L].
- Python port: about 220 lines (pack parse + codebook dequant + FWHT for engram rows about 70, mel 30, loop 40, backend 35, gate 15). Largest port of the three, but mechanical.
- Toolbar runs encoder on GPU and decoder on WASM; a 3090 will likely want the same split (decoder CPU or CUDA via IO binding) [U].

Server GPU options:

| Rank | Path | Notes | Tag |
|---|---|---|---|
| a | ONNX files on CUDA EP | ReduceLogSumExp, Gather, Tile, Sin/Cos all have CUDA kernels. The export uses a max-shifted LSE in the encoder (stable). | [V] kernels |
| b | `pip install cactus-compute` (4.4.0 on PyPI): `cactus.transcribe("clip.wav")` | Native engine, CPU (and ARM), no CUDA path documented. Useful as a CPU reference. | [V] card, [U] x86 build |
| c | sherpa-onnx | None known for Whistle. | [U] |

Licence: Apache-2.0 (base card and export card). No restriction. [V]

Recommendation: path (a), effort M. Run encoder on CUDA, start with the decoder on CPU EP. The model is 17 MB, so expect the GPU to help little; this is a "can it serve" row, not a speed row.
Riskiest unknown for a GPU run: per-step decoder latency on CUDA (about 1100 constants and Shape ops per step could make it slower than CPU), and encoder output parity (Sinkhorn/LSE) with the CPU result.

## 3. Fluid Speech Mini

| Item | Value | Tag |
|---|---|---|
| Registry rows | `webgpu-fluid-speech-mini` (:1415, loader `fluid-mini`, unproven); `local-fluid-speech-mini` (:1557, loader `fluid-mini-ort`, ready) | [V] |
| Toolbar upstream | `mosiah/fluid-speech-mini-onnx-webgpu` rev `4c63803a0204f141cca5f83495f6a2669c078d21`, CC-BY-4.0. Only `encoder.onnx` and `.data` differ from the original (integer zero points + correction term so the WebGPU kernel accepts them) | [V] card |
| Server upstream (recommended) | `FluidVoice-Labs/fluid-speech-mini-onnx` rev `fc592620325027419883cf272e70588d8a788c0a`, CC-BY-4.0, not gated | [V] HF API |
| Files (original) | `encoder.onnx` 426,102 B sha `f8b3a45e71a33b44179a21ef6d6474779747846c4b01c9fd690abcebb88bea86`; `encoder.onnx.data` 253,429,760 B sha `f865c582bec1bd57aa7f2242f3739f38987b7bf471fee4dca7d5c2714eec0747` (must sit beside the .onnx). Same as toolbar: `frontend.onnx` 8,697,130 B `cdbea066...43b7`, `decoder.onnx` 24,461,296 B `9ac7e6c2...9af8`, `joint.onnx` 11,840,320 B `2e704908...5253`, `tokenizer.json`, `config.json`, `mel_filters.npy` (registry :1458-:1500). About 302 MB | [V] |
| Quantisation | Encoder 2- and 4-bit MatMulNBits (264 nodes); decoder/joint fp16 weights cast to fp32; frontend fp32 conv | [V] |
| Limits | `config.json`: `max_single_pass_seconds` 40, `frontend_chunk_frames` 50. CPU row records 40, GPU row 30 / chunk 26 | [V] |
| Evidence | CPU row verify-rows WER 0, rtf 0.54. Lab: JS port equals the Python reference on onnxruntime-node and ORT-Web; WER 0 on the 18-word clip; CPU WASM rtf 1.49 (1 thread); SwiftShader GPU output identical. Card: avg WER 4.53 on 8 sets (Core ML 4.54). Ratings CPU 1.9% / 7.7 s, GPU 2.89% / 8.7 s (provenance not recorded) | [V]/[L]/[U] |

Toolbar decode pipeline (`app/stt/adapters/loaders/fluid-mini-ort.mjs`, 326 lines; wrapper `webgpu/loaders/fluid-mini.ts`, 133 lines): a port of upstream `transcribe.py`.
- Features in JS (`:121-157`): pre-emphasis 0.97, centred STFT 512/400/160, 128 mels from `mel_filters.npy`, log, per-bin normalisation over valid frames.
- `frontend.onnx` (chunked conv subsampling, 50-frame chunks with one frame of context, `:15-37`, `:252-259`), then `encoder.onnx` (`hidden_states`, `length` to `encoder_out`, `:261-265`).
- Decoder: greedy token-and-duration (TDT). LSTM `decoder.onnx` (token, h_in, c_in; 2 layers x 640) and `joint.onnx` (frame, decoder_out to logits: 8193 tokens + 5 durations 0..4); blank 8192, max 10 symbols per step (`:188-206`). Tokenizer decode joins pieces, `▁` to space (`:159-176`).
- Long audio: `splitLong` cuts at the quietest point near 30 s (`:209`).
- Python port: not needed. The upstream script is already Python + numpy + ORT (13 KB), and has `--provider cuda`: encoder and frontend on CUDA, decoder and joint stay on CPU (`transcribe.py` lines 96-121). Adapt it: drop the CLI, keep `log_mel`, `greedy_tdt`, `split_long`, about 150 lines. [V]

Server GPU options:

| Rank | Path | Notes | Tag |
|---|---|---|---|
| a | Upstream script on `onnxruntime-gpu` | Vendor-supported CUDA path, "tested with ORT 1.31 on Linux/Windows/macOS". We have not run it. Use ORT >= 1.31. | [V] card, [U] our run |
| b | NeMo / PyTorch | None published for Fluid (Core ML and GGUF builds exist). Base is Parakeet TDT 0.6B v3 but decoder/joint are Parakeet Ultra's, so it is not a drop-in. | [V] |
| c | sherpa-onnx | Not known. GGUF build exists (C++). | [U] |

Licence: CC-BY-4.0, commercial use allowed. Must credit: "Fluid Speech Mini by FluidVoice. Built on NVIDIA Parakeet TDT 0.6B v3 and Moondream Parakeet Ultra." Keep LICENSE and NOTICE with any copy we ship. Nothing forbids server use. [V]

Recommendation: path (a), effort S. Point the server registry at the original repo (the toolbar's WebGPU copy changes only the encoder and is not meant for native ORT).
Riskiest unknown for a GPU run: the 2-bit MatMulNBits layers on CUDA (kernel needs block 64/128 and N a multiple of 128 for the fast path; otherwise slower path), and CUDA output equal to CPU text.

## 4. Nemotron Speech Streaming EN 0.6B (560 ms)

| Item | Value | Tag |
|---|---|---|
| Registry row | `webgpu-nemotron-streaming` (:1830, loader `nemotron-stream`, unproven). No CPU row. | [V] |
| Toolbar upstream | `mja00/nemotron-speech-streaming-en-0.6b-webgpu` rev `1a8ebba8c1ea3a074b1748729ab5816a53d140ab`. Derived from sherpa export `csukuangfj2/sherpa-onnx-nemotron-speech-streaming-en-0.6b-560ms-2026-04-25`; encoder MatMul weights to 4-bit (block 32, symmetric); decoder and joiner unchanged | [V] card |
| Files (q4) | `encoder.q4.onnx` 42,083,096 B sha `4ae3e101...4e64`; `encoder.q4.data` 637,898,752 B sha `a87f8f00...afe`; `decoder.onnx` 28,883,664 B sha `17614cc0...67fe`; `joiner.onnx` 6,894,757 B sha `d4ef2398...0d03`; `tokens.txt` 8,952 B sha `dc0b4584...88ff` (registry :1882-:1915) | [V] |
| fp32 alternative | Sherpa export rev `d655d5f6c5e6a01525a0c905e548facbb1feba5e`: `encoder.onnx` 42,034,777 B + `encoder.data` 2,436,567,040 B; same decoder and joiner hashes. Fits a 24 GB 3090 easily | [V] HF API |
| Limits | None recorded; it is a streaming model. Memory flat to 10 min (peak 1.97 GB) | [V] registry |
| Evidence | Registry speed run (CPU, ORT-Web WASM, 8 threads): 0.45x real time; "WER" values 1.67 to 1.96 in `speedMeasured` come from alternated test clips and look like a ratio over 100%, unexplained, so do not read it as accuracy. Ratings text says 2.3%. NVIDIA card: avg WER 7.07 at 0.56 s chunks, 6.93 at 1.12 s, on the Open ASR sets. No GPU run | [V]/[U] |

Toolbar decode pipeline (`app/renderer/app/webgpu/loaders/nemotron-stream.ts` 257 lines, `nemotron/features.ts` 134 lines):
- Features in JS (`features.ts:8-18`, `:72-133`): 128 Slaney mels, 25 ms periodic Hann, hop 10 ms, n_fft 512, pre-emphasis 0.97, `log(max(power, 1.19e-7))`, NO normalisation; sherpa framing (reflect at start, zeros after end). One step = 65 frames, advancing 56 (560 ms).
- Encoder (cache-aware FastConformer, 24 layers): inputs `audio_signal` [1,128,65], `length` int64 [1]=65, `cache_last_channel` [1,24,70,1024], `cache_last_time` [1,24,1024,8], `cache_last_channel_len` int64 [1]; the `*_next` outputs feed the next step (`nemotron-stream.ts:141-163`). Input names are read from the graph, not hard-coded.
- Decoder loop: greedy RNN-T, at most 10 symbols per encoder frame, blank is the last token (id 1024). Prediction net = 2-layer LSTM (state [2,1,640], fixed batch 1), joiner takes frame [1,dim,1] and decoder output (`:92-138`).
- Detokenise: `tokens.txt` "piece id" lines, drop `<...>`, `▁` to space (`:65-80`). 80 ms of lead silence and 0.6 s of tail silence are added around a one-shot clip (`:23-25`).
- Python port: about 170 lines (features 50 with numpy, chunk loop 30, greedy 60, tokens 15, state plumbing). A one-shot 28 s clip is about 50 sequential encoder steps.

Server GPU options:

| Rank | Path | Notes | Tag |
|---|---|---|---|
| a | The same ONNX files on CUDA EP, loop ported | q4 (638 MB) or fp32 sherpa export. Which is faster on CUDA is unknown. Decoder/joiner are tiny; keep them on CPU like the toolbar's helper design. | [U] |
| b | `transformers>=5.13.0`: `AutoModelForRNNT` + `AutoProcessor`, `model.generate(**inputs)`, `device_map="auto"`; streaming via `TextIteratorStreamer`. Or NeMo (`nemo_toolkit[asr]` 3.1.0, `ASRModel.from_pretrained`, cache-aware script with `att_context_size=[70,6]` for 560 ms) | Official. Card lists Ampere as supported hardware, tested on A100/A6000/V100. HF default lookahead is 13 (1.12 s); supported 13, 6, 1, 0. How to pass 6 in offline `generate` is not in the card. NeMo is a heavy install. | [V] card, [U] lookahead arg |
| c | sherpa-onnx | Supports online NeMo transducers; archives at 80/160/560/1120 ms (registry research note). Other agent's scope. | [V] notes |
| d | GGUF q8 (`nemotron-speech-streaming-en-0.6b.q8_0.gguf`, 700 MB) with NeMo-Speech.cpp | C++ tool, not Python. Skip. | [V] card |

Licence: NVIDIA Open Model License. Commercial use allowed; you may create and distribute derivatives; NVIDIA claims no rights in outputs. If we distribute the model (for example baked into a Docker image) we must include the Agreement and a Notice file with "Licensed by NVIDIA Corporation under the NVIDIA Open Model License". Rights end if you bypass a guardrail or sue over the model's IP. NVIDIA may update the Agreement; use must follow Trustworthy AI terms. Nothing forbids server use. Download at first start instead of baking it in, to keep redistribution out of it. Model is English only. [V] LICENSE.md in the mja00 repo, NVIDIA card.
Note: NVIDIA also released a newer multilingual `nemotron-3.5-asr-streaming-0.6b` (June 2026). Not evaluated. [V] card banner

Recommendation: path (b) transformers first (effort S, to get a GPU row fast), then path (a) as effort M-L if we want the same 560 ms behaviour as the toolbar, a CPU test path on the dev box, or true streaming sessions later. If sherpa is chosen elsewhere for Nemotron, skip (a).
Riskiest unknown for a GPU run: whether the cache-aware encoder (24 layers, large cache tensors fed in and out every step) is fast on CUDA EP through the Python API without IO binding, and q4 versus fp32 speed and WER on the 3090.

## What I could not verify

- No GPU run of anything. All "GPU" evidence in the registry is SwiftShader software WebGPU.
- Cohere graph ops come from the first 12 MB (encoder) and 6 MB (decoder) of each file; weights were not downloaded. Op counts there are approximate.
- CUDA kernel coverage is from ORT's `OperatorKernels.md` on main, not from a pinned 1.31/1.32 release; dtype-per-node placement was not tested.
- Where `ratings` numbers in the registry (accuracy %, speed s) come from, and what the Nemotron `speedMeasured.wer` 1.67 to 1.96 means.
- transformers behaviour for Cohere and Nemotron is from the model cards only (not installed or run); torch CPU speed on the dev box is unknown.
- Whether `cactus-compute` 4.4.0 has an x86 Linux build.
- sherpa-onnx support for the other three models (out of scope).
