# Verdict input: Fluid Speech Mini and Pro on CPU (ORT) and WebGPU (ORT-Web)

Tags: V = opened primary source (URL given), R = secondary, A = assumed, UNKNOWN = not verifiable.
Sources opened 2026-12-17: HF API and raw READMEs for both repos, HF tree listings, Context7 ORT docs (/websites/onnxruntime_ai).

## Fluid Speech Mini

### (1) Files, sizes, quantization, license, URLs
- Original (CPU/CUDA, native ORT): https://huggingface.co/FluidVoice-Labs/fluid-speech-mini-onnx (rev fc59262). V
  - encoder.onnx 0.50 MB + encoder.onnx.data 253.68 MB; decoder.onnx 24.46 MB; joint.onnx 11.84 MB; frontend.onnx 8.70 MB; tokenizer.json 1.16 MB; mel_filters.npy 0.13 MB; transcribe.py 13 KB (reference loader). Total about 299 MB (usedStorage 299,305,794 B on the mosiah repo). V (HF tree API)
  - Quantization: 2- and 4-bit weights in MatMulNBits (V card, "packed in memory"). Activations fp32. V
  - License: CC-BY-4.0, credit "Fluid Speech Mini by FluidVoice". V
- WebGPU copy: https://huggingface.co/mosiah/fluid-speech-mini-onnx-webgpu (sha 4c63803). V
  - Only encoder.onnx and encoder.onnx.data were changed (zero points made integer, plus a correction term). Other files are byte-identical to the original. V (card)
  - Same license, base_model = FluidVoice original. V
  - Card says: "Not made or endorsed by FluidVoice, NVIDIA or Moondream." V

### (2) Versions
- Native ORT: original card says "Tested with ONNX Runtime 1.31 on Linux, Windows and macOS", CPU or CUDA. V
- ORT-Web WebGPU, mosiah card: worked on 1.24.3, 1.26, 1.27, 1.29, 1.30; did NOT work on 1.25 and 1.28. V (card claim, self-reported)
- Why 1.25 and 1.28 fail: UNKNOWN (card gives no error text).
- ORT-Web 1.31: not in the mosiah tested list. UNKNOWN.
- Why the stock file fails on WebGPU: MatMulNBits zero points stored as float; ORT-Web WebGPU accepts only integer zero points, so it falls back to WASM. V (card)
- ORT-Web entry: `import * as ort from 'onnxruntime-web/webgpu'` plus `executionProviders: ['webgpu']`. V (ORT docs via Context7, https://onnxruntime.ai/docs/tutorials/web/ep-webgpu.html)

### (3) fp16 / shader-f16
- Not stated in either card. The model runs in fp32 math with 2/4-bit weights. shader-f16: not needed by the card; UNKNOWN whether it is required on any adapter.

### (4) Architecture and loader
- FastConformer TDT (Parakeet family, Parakeet v3 + Ultra decoder/joint). V
- Separate graphs: frontend.onnx (conv front end, run in time chunks), encoder, decoder, joint. Mel filters in mel_filters.npy; tokenizer.json. V
- Not a parakeet.js layout (names and mel handling differ), so a new loader is needed in our app. A (our note, `_review/full-scan/research/small-webgpu-models.md`).
- The original reference script keeps decoder and joint on the CPU EP. V (transcribe.py per our note). Whether the mosiah copy runs decoder/joint on WebGPU: UNKNOWN.
- Loader must: load 4 graphs + external .data, mel_filters.npy, feed mel features in time chunks, run TDT greedy decode, map tokens via tokenizer.json.

### (5) Independent proof on WebGPU
- Only the mosiah uploader's own test: Apple M-series, Chromium, 8.4 s clip ~1.9 s WebGPU vs 4.2 s WASM. R (uploader, not independent).
- No Windows or NVIDIA/AMD/Intel GPU evidence in any source. UNKNOWN for our target hardware.

### (6) Blocker, one line
ORT-Web WebGPU result is only on Apple Chromium (1.24.3–1.30), 1.31 untested, 1.25/1.28 failed without a reason, and no Windows GPU proof exists.

### CPU verdict input
- Vendor ran native ORT 1.31 on Windows CPU (V card). Our app needs a new loader (A). CPU for Mini: feasible.

## Fluid Speech Pro

### (1) Files, sizes, quantization, license, URLs
- ONNX repo: https://huggingface.co/FluidVoice-Labs/fluid-speech-pro-onnx (sha fa588e9). V
- fp32 (onnx-asr names): encoder-model.onnx 0.90 MB + encoder-model.onnx.data 2,594,971,648 B (2.59 GB); decoder_joint-model.onnx 7.8 KB + .data 72,548,352 B; vocab.txt. V (HF tree API)
- int8 (MatMulNBits, 8-bit weights, fp32 math): encoder-model.int8.onnx 0.96 MB + .data 745,971,712 B (0.75 GB); decoder_joint-model.int8.onnx 8.6 KB + .data 53,817,344 B. Total about 801 MB. V (card table and tree)
- sherpa layout: encoder-model.int8.onnx, decoder.int8.onnx (+ .data 47.25 MB), joiner.int8.onnx (+ .data 6.56 MB). V
- Clean-mode variants also exist (`*.clean*`). V
- License: CC-BY-4.0. V
- Base: NVIDIA Parakeet TDT 0.6B v3 via FluidVoice-Labs/fluid-speech-pro (NeMo). V

### (2) Versions
- Card names only onnx-asr and sherpa-onnx (CPU). No ORT or ORT-Web version stated. UNKNOWN for ORT version.
- Card says nothing about WebGPU, ORT-Web or GPU for the ONNX build. V (absence in card)

### (3) fp16 / shader-f16
- Pro fp32 needs no fp16. int8 uses MatMulNBits 8-bit weights; no fp16 stated. shader-f16: UNKNOWN for any WebGPU run (no evidence).

### (4) Architecture and loader
- FastConformer TDT, 0.63B params. V. Separate encoder and decoder_joint (or decoder/joiner for sherpa). V
- onnx-asr can load it directly with `load_model("FluidVoice-Labs/fluid-speech-pro-onnx", quantization="int8")` (Python). V
- Our app would need a JS loader; none exists in the repo for this layout (A).

### (5) Independent proof on WebGPU
- None found for the ONNX build. Our repo registry has a `webgpu-fluid-speech-pro` row (fp32, 2.59 GB) that was never run on GPU (our note `_review/full-scan/session-handoff-facts.md`: "Fluid GPU never run"). V (our note)

### (6) Blocker, one line
WebGPU needs the fp32 2.59 GB encoder (or a self-made fp16/4-bit conversion, which is our work, not the vendor's), and no WebGPU evidence exists.

### CPU verdict input
- Vendor documents CPU use via onnx-asr and sherpa-onnx (V), and our notes say a WASM/CPU Pro run worked on Windows logs (R, our note). The int8 set is about 801 MB, so it is not "small"; load time on a CPU PC is UNKNOWN.

## Verdict table (inputs only; decision is the caller's)

| model | CPU | WebGPU | blocker (one line) | confidence |
|---|---|---|---|---|
| Fluid Speech Mini (mosiah WebGPU copy, 299 MB) | YAY-conditional: vendor ran native ORT 1.31 on Windows CPU (V); needs a new JS/Node loader | NAY-for-now: ORT-Web only proven on Apple Chromium 1.24.3–1.30 (R); 1.31 untested; 1.25/1.28 fail with no reason; no Windows GPU proof | ORT-Web 1.31 untested and 1.25/1.28 failures unexplained; no Windows GPU run | Medium (CPU), Low (WebGPU) |
| Fluid Speech Pro (ONNX, int8 801 MB / fp32 2.67 GB) | YAY-conditional but not "small": vendor-documented on CPU (onnx-asr, sherpa-onnx); ORT version UNKNOWN | NAY: no vendor or independent WebGPU evidence; fp32 encoder is 2.59 GB; our fp32 GPU row never run | 2.59 GB fp32 encoder on WebGPU with no evidence, and no JS loader for this layout | High (NAY on WebGPU), Medium (CPU) |

## Gaps (UNKNOWN)
- ORT-Web 1.31 on the mosiah encoder (untested by anyone we found).
- Why 1.25 and 1.28 fail.
- Whether decoder/joint run on WebGPU in the mosiah copy.
- shader-f16 need, maxBufferSize behaviour for 253 MB external data on Windows GPUs.
- Pro ORT version and load time on CPU.
