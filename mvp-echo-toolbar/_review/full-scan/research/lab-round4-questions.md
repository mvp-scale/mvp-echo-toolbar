# Round 4 (the last one): we need your exact recipes for the GPU rows, plus a few yes/no facts

Please answer step by step. For every item use this shape, so we can act on it without a follow-up:

- **Answer:** yes / no / number / "not tested".
- **Evidence:** what you ran it on (GPU, driver, OS, browser or Electron version, ORT-Web version) and the date; or "not run".
- **Recipe:** the exact steps, settings, file names and code lines you used (copy-paste; no summary). Where code is short, paste it.
- **Unknown:** what you did not verify.

"Not tested" is a fully acceptable answer; a guess presented as a fact is not.

## What we have (so you do not need to ask)

- App: Electron **43.4.0** (Chromium-based), Windows 11 only, packaged exe. WebGPU runs in a hidden renderer window loaded from `file://` (no cross-origin isolation, so WASM runs single thread).
- Runtime: `onnxruntime-web` **1.30.0**, imported through `onnxruntime-web/webgpu` (native WebGPU EP, asyncify wasm), vendored locally, no CDN. We previously ran 1.24.1 (JSEP).
- GPU rows (each currently verified only on SwiftShader, a software adapter; no real-GPU run since the version change):
  1. Parakeet TDT 0.6B **v2**, fp16 encoder on WebGPU + int8 decoder on WASM, through parakeet.js (this row worked on real hardware on 1.24.1).
  2. Parakeet **Redux** (4-bit MatMulNBits encoder + int8 decoder_joint), repo `mrfakename/parakeet-redux-ONNX` rev 0f1264f.
  3. **Whistle**, repo `mrfakename/whistle-ONNX` rev 14fc92c (encoder fp16 or fp32 on WebGPU, decoder on WASM), ported from your Space's JS.
  4. **Fluid Speech Mini**, repo `mosiah/fluid-speech-mini-onnx-webgpu` rev 4c63803.
  5. **Cohere Transcribe Nano q4**, repo `ryusei` (encoder 240 MB + decoder 114 MB).
- Our rules: GPU single pass is capped at 30 s; sessions are created one at a time; fail loudly rather than fall back to WASM silently; a row is `ready` only with a real-run proof (WER, 0 words on silence, deterministic).

## A. Parakeet v2 on ORT-Web 1.30.0 (our most trusted GPU row; we changed its runtime)

**A1.** Have you run v2 (fp16 encoder, int8 decoder, parakeet.js layout) on `onnxruntime-web` **1.30.0** with the native WebGPU EP on a real GPU? Give: same WER as 1.24.x? load ms? RTF? GPU, driver, browser. If not run: which exact ORT-Web version produced your WebGPU numbers, and did you see any fp16 numerical or output change between 1.24.x and 1.30.0?

**A2.** ORT issue 33755: SkipLayerNormalization returns all zeros, with no error, when a tensor exceeds `maxStorageBufferBindingSize` (fix merged after 1.31.1, in no stable release). Did you hit it with v2, and is a 30 s cap enough on a default 128 MiB limit? Do you call `requestDevice` with higher `requiredLimits` (paste the code)? Which limit values did you ask for, and did any adapter reject them?

## B. The other four GPU rows (software-only evidence so far)

**B1. Redux:** on a real GPU with ORT-Web native EP (1.30.x): WER, RTF, load ms, adapter. Any adapter (Intel iGPU, AMD) where it threw, returned empty text, or ran on WASM silently? Paste the session options and the session-create order you used.

**B2. Whistle:** on a real GPU, is `encoder_fp16.onnx` output identical to `encoder.onnx` (fp32) after decoding (same text on your reference clip)? On adapters without `shader-f16`, is falling back to the fp32 encoder correct, and what is the extra load/VRAM cost? Which `ort.env` and `SessionOptions` values did the Space need (paste them)?

**B3. Fluid Speech Mini:** the model card says ORT-Web 1.25 and 1.28 fail while 1.24.3 to 1.30 work (Apple only). (a) What exactly fails in 1.25 and 1.28 (op, kernel, error text)? (b) Has anyone run it on Windows D3D12 (NVIDIA, AMD or Intel)? (c) Which of its 4 graphs (chunked conv frontend, encoder, LSTM decoder, joint) must run on WASM and which on WebGPU? (d) Paste the exact session options and the feature-extraction/normalisation code from `transcribe.py` we must match.

**B4. Cohere Transcribe Nano q4:** do you know of any working WebGPU run (any browser or GPU)? If not, which ops in the q4 encoder or decoder are not supported by the native WebGPU EP, so we know whether to keep it CPU-only?

## C. Windows and Electron specifics (what a software adapter cannot show)

**C1. Adapter choice:** on a hybrid laptop (Intel UHD + NVIDIA) and on an Intel iGPU alone, which adapter does Chromium/Electron request by default, how do you force the discrete one (flags or `powerPreference`, paste exact), and what VRAM or shared-memory budget per row is safe? (Your lab saw +3.14 GB and a tab crash when a second engine loaded on an iGPU.) Give a per-row memory number, or "not measured".

**C2. AMD:** any WebGPU run of these rows on AMD (RDNA 2/3 or iGPU)? If none, is there a known AMD-specific failure (shader compile, shader-f16 absent) to plan for?

**C3. Packaging:** does the packaged Windows exe need `dxcompiler.dll` and `dxil.dll` beside it for WebGPU, and does it ship them by default in Electron 43? Which Electron major did you validate WebGPU and fp16 (`shader-f16`) with?

## D. Acceptance

**D1.** Whistle returned 2 words on 3 s of silence on every ORT arm, including the WASM reference. Did you put an RMS gate in front of Whistle (threshold, frame size), and what is its false-negative rate on quiet speech? Which of the five rows above need that gate to meet your "0 words on silence" check?

**D2.** For each of the five rows, give the **reference output** we can diff against: the exact clip (name and sha256), the expected text, and the first 10 token ids, and the WER you measured. If you have no clip in common with us, use the clip you used for your own acceptance table and tell us its name and sha256.

## If you can only answer part of this

Answer in this order: A1, B1, B3, C1, C3, A2, B2, D2, B4, C2, D1.
