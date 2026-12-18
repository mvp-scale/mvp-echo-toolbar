# Verdict input: Cactus Whistle and Cohere Transcribe 2 Nano on WebGPU (2026-12-17)

Tags: V = opened primary source (URL given), R = secondary/tool output, A = assumed, M = measured in lab notes, U = UNKNOWN.

Bottom line: **Whistle on WebGPU: NAY** (no verifiable WebGPU build; the maintainer's claim is unverified). **Cohere Nano on WebGPU: conditional, NOT YAY yet** (a WebGPU-targeted ONNX export exists, but no loader, no test, and the 355 MB q4 set is not "small").

## 1. Cactus Whistle

- Architecture: **U.** The HF card does not name a parent model (V https://huggingface.co/Cactus-Compute/whistle). Lab registry says only "Whistle by Cactus Compute" (V app/stt/model-registry.json:793).
- Publisher / licence: Cactus Compute, Apache-2.0 for model and runner (V https://huggingface.co/Cactus-Compute/whistle; V https://github.com/Cactus-Compute/cactus, "Apache 2.0, including the prebuilt runtime binaries").
- Files / formats: `whistle.cact` (16,919,407 B, sha b6e02f04…, commit 88cb00e) = the CPU runtime format (V all-models-plan.md P16). Repo also has `checkpoints/whistle.safetensors` (~220 MB each; two checkpoints, about 458 MB total repo) (V registry note, all-models-plan P16). No ONNX, no GGUF on the card (V). Card tags include `webassembly` and 5 quantizations (V). Cactus runner: `cactus.exe` 1,618,944 B and `cactus.wasm` 1.2 MB (V all-models-plan P14/P15).
- Runner used by the app: `cactus.exe --model whistle.cact --audio clip.wav --audio-language en --threads 4` (V registry line 804).
- Sources: https://huggingface.co/Cactus-Compute/whistle ; https://github.com/Cactus-Compute/cactus (runtime section points to a HF tree, releases/4.0.0).

2. ONNX / WebGPU path: **none verified.** The Cactus repo page does not mention WebGPU, CUDA, or Metal backends by name; it links out for platforms (V github page). The card's only browser artifact is `webassembly` tag plus a community Space `mrfakename/whistle-webgpu` that links to the model. I did not open that Space (U: what it runs, whether it is WebGPU or WASM). The registry's earlier "community whistle.pack + ONNX graphs" claim was not found on HF (V registry line 853; all-models-plan line 58). Required ops: U (no ONNX graph exists to list).

3. Lab WASM run (V `_review/full-scan/research/asr_results/answers2.md:7,28`): `cactus-needle` 0.3.0 (npm) in a Worker in Chrome on the XPS 15; 16.9 MB download; load+warm 176 ms; no WER recorded; decode speed not recorded (M load, U rest). Non-speech result: 4 words through the energy gate (answers2.md:143; a3.md:89). Music/noise test was declined (a3.md:89), so Whistle robustness is U.
   What stops the same artifact on WebGPU: the artifact is a Cactus engine binary/WASM (`cactus.wasm`, `whistle.cact`), not an ONNX graph that ORT-Web can take. There is no WebGPU backend in the artifact set we have (V cactus.exe imports only WS2_32, KERNEL32, UCRT per all-models-plan P14; A that the WASM has no WebGPU code, U until its source is read).

4. Loader needs (if a WebGPU route existed): U. Cactus runs its own feature extraction and decode; no tokenizer/loop exposed to us.

5. Independent WebGPU proof: **none found.** The maintainer's claim is not a source we can cite (U). The only WebGPU-labelled item is the unverified Space above.

6. Blocker (one line): No WebGPU build of Whistle exists in any source we opened; the Cactus engine is native/WASM CPU only (V registry line 820, all-models-plan line 58); the maintainer's claim is unverified.

## 2. Cohere Transcribe 2 Nano

- Architecture: Cohere Transcribe 2.0 Nano, ~450M params (V small-webgpu-models.md line 25, cited from model card; R). Encoder with CTC word-timestamp head, decoder with explicit KV cache (V https://huggingface.co/ryusei-46/cohere-transcribe-2-nano-ONNX).
- Publisher / licence: Cohere Labs base model, Apache-2.0 (V https://huggingface.co/CohereLabs/cohere-transcribe-2.0-nano, via registry line 231 and ryusei card). ONNX export by ryusei-46, Apache-2.0 (V ryusei card).
- Files (V ryusei card, bytes):
  - `onnx/encoder_q4.onnx` 240,120,365 B; `onnx/decoder_q4.onnx` 114,459,183 B (q4 total 355 MB, the card's own WebGPU set, "（WebGPU 用）").
  - `onnx/encoder_int8h.onnx` 340,897,245 B; `onnx/decoder_int8.onnx` 92,517,497 B (WASM set, "（WASM 用）").
  - URL: https://huggingface.co/ryusei-46/cohere-transcribe-2-nano-ONNX
  - Other exports: onnx-community q4 ~543 MB, q4f16 371 MB; rjwittams q4 286–290 MB (R small-webgpu-models.md lines 25, 45).
- Formats: ONNX only. No GGUF, no Cactus weights for this model.

2. ONNX export and ops (V ryusei card): opset 17, exported via TorchScript from fp32, no retraining. Encoder input `input_features` float32 [1,T,128] log-mel 16 kHz; outputs cross_k/cross_v (4 layers each) and `timestamp_logprobs` [1,S,14965]. Decoder inputs `input_ids` int64 plus past_k/past_v (4 layers) and cross tensors; outputs `logits` [1,1,16384] and present_k/present_v. q4 = MatMulNBits, block 32, **symmetric**; activations fp32 (V card). Zero-point type is not stated (U). Our earlier WebGPU concern (float zero points in the Fluid `MatMulNBits` encoder, forcing WASM fallback) is R (small-webgpu-models.md line 33), not checked on this file.
   WebGPU op support: **U.** The ORT WebGPU EP docs page I opened (V https://onnxruntime.ai/docs/execution-providers/WebGPU-ExecutionProvider.html) has no operator table. Context7 has no onnxruntime-web library entry (R, resolve returned only unrelated libs). The op list therefore cannot be verified from primary docs here.

3. Lab run (M): Cohere q4 CPU WER 0 on the reference clip and pooled 0.062 on eval-v1 (all-models-plan P18 and line 8, ORT CPU, Linux). Not run on WebGPU anywhere (answers2.md:7 "Cohere Nano (any variant)" never run in browser; registry line 252 says the WebGPU loader is missing).

4. Loader needs (V card + registry): two graphs, encoder once per utterance, decoder loop with KV cache (4 layers past_k/past_v, present_* outputs fed back), argmax over 16384 logits, timestamp head, log-mel frontend at 16 kHz (no dither) which must be written in JS (the card does not supply it as a graph); tokenizer file not verified (U). Windows of 30–35 s (R small-webgpu-models.md line 11). Roughly the Earshot port work (registry line 242) — effort not estimated.

5. Independent WebGPU proof: the ryusei card says the q4 set is for WebGPU but reports **no WebGPU test, browser or version** (V card: "The accuracy table was measured on CPU"). Earshot's custom WGSL decoder (R, small-webgpu-models.md line 11) is a different route, not this file. None found: U.

6. ORT-Web version: the candidate upgrade to onnxruntime-web 1.31.1 is **U** for this model. Registry says 1.24.1 fails on a Conv in Redux (V registry line 576, 609) and 1.31.1 JSEP also fails there (V registry line 609). Whether 1.31.1 native WebGPU EP runs the Cohere graphs is UNKNOWN.

7. Blocker (one line): No loader is written and no WebGPU run exists for the ryusei q4 graphs; the WebGPU op set for MatMulNBits zero points and the 1.31.1 upgrade are unverified.

Size / "any Windows PC with GPU" claim: encoder+decoder q4 = 355 MB (V). "Small and quick to load" is not established: U for load time on any GPU. Lab GPU evidence is only Parakeet on an RTX Ampere (R session notes; webgpu-runtimes.md), and Cohere GPU was reported not working on the maintainer's machines (R questions3.md line 9 "Cohere Nano ... on GPU not done"; registry line 252).

## Table

| model | CPU | WebGPU | blocker (one line) | confidence |
|---|---|---|---|---|
| Cactus Whistle (`whistle.cact`, 16.9 MB) | YES (V: Wine check, WER 0 on 6.6 s clip; WASM RTF 0.18 on ref clip, all-models-plan P14/P15) | NAY (no WebGPU build or source found; Cactus engine is CPU/WASM; maintainer claim unverified, Space `mrfakename/whistle-webgpu` not opened) | No WebGPU build exists in any source opened; the maintainer's claim is unverified | high (NAY), low on the maintainer's claim |
| Cohere Transcribe 2 Nano (ryusei q4, 355 MB) | YES (M: ORT CPU WER 0 and eval 0.062, Linux) | UNKNOWN, leaning NAY today (WebGPU-targeted ONNX export exists, no loader, no test, 1.31.1 op support unverified) | No loader is written and no WebGPU run exists; WebGPU op support and the 1.31.1 upgrade are unverified | medium |

## Gaps (UNKNOWN)
- Whistle architecture, parent model, and the contents of `mrfakename/whistle-webgpu`.
- ORT WebGPU op table, MatMulNBits zero-point type, and whether 1.31.1 runs the Cohere or Whistle graphs.
- Any WebGPU run on an arbitrary Windows GPU PC beyond maintainer-reported Parakeet.
- Cohere tokenizer file and log-mel frontend parity.
