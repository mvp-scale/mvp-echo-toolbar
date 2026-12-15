# WebGPU runtimes research (2026-12-15)

Partial. Sources: repo src (node_modules/parakeet.js 1.4.4), Context7 (ORT-web: no relevant hit, returned demucs-web docs), WebSearch.

## Q1 Versions and loader acceptance
- Installed: parakeet.js 1.4.4, onnxruntime-web 1.24.1 nested (package.json "version").
- Newest parakeet.js: UNKNOWN. Searches only surfaced 1.4.4 (jsDelivr, ~258 days old page). No changelog found.
- Newest onnxruntime-web: UNKNOWN (not checked).
- fp16 / decoder option changes in 2026: UNKNOWN.
- encoderDataUrl / decoderDataUrl: accepted only as single string each (src/parakeet.js:133-134).
  externalData is built as one entry `[{data: encoderDataUrl, path: filenames.encoder + '.data'}]` (src/parakeet.js:206-212); decoder same (:214-219). Requires `filenames`. Multi-part array: NOT supported by the wrapper. ORT's `externalData` is itself an array, so the wrapper is the limit, not ORT. Patch would be to pass the array through.
- Hub: src/hub.js:384-385 maps exactly one `${filename}.data` per component (optional). No multi-part resolution.
- Separate decoderDataUrl: supported (src/parakeet.js:214-219). Note decoder is forced to WASM in webgpu/hybrid modes.
- Mel/subsampling config: no loaderOptions in 1.4.4 (grep empty). Accepted knobs: nMels (default 128, src/parakeet.js:244), subsampling (default 8, :138), windowStride (default 0.01, :139). Model configs in src/models.js:53,65 set subsampling 8. A Fluid/Phonon encoder with other mel/subsampling must be passed explicitly; the encoder's own config is not read.

## Q2 Cohere-style encoder + custom decoder (Earshot) in hidden Electron renderer
- UNKNOWN. Not researched. Loader inputs/outputs not determined.

## Q3 Isolated WebGPU probe on a Windows GPU PC
- Not researched beyond one search. UNKNOWN for mrfakename/phonon-2.5-english-webgpu internals and ORT-web's own WebGPU test tooling.
- Plan (unverified): static Node server + page; log `navigator.gpu.requestAdapter()` info, `adapter.features.has('shader-f16')`, `adapter.limits.maxBufferSize`; wrap `ort.InferenceSession.create` in try/catch; `device.lost.then(...)` for device-lost; print JSON (load ms, RTF, WER vs reference text).

## Q4 Chromium/Electron 43 WebGPU on Windows, Ampere
- Electron 43 flags and D3D12 requirements: UNKNOWN (not checked).
- shader-f16 on Ampere: UNKNOWN.
- 2 GiB maxBufferSize vs 2.59 GB encoder: maxBufferSize caps a single GPU buffer, so one tensor > 2 GiB cannot be one buffer. File-level split (external data) helps only if each initializer/tensor is < limit. Split is per tensor, not per byte. A tensor > maxBufferSize cannot be split further and will fail. Whether Fluid's encoder has tensors > 2 GiB: UNKNOWN (inspect the .onnx graph).
- Related risk (WebSearch, GitHub onnxruntime #33755): when a tensor exceeds maxStorageBufferBindingSize, WebGPU SkipLayerNormalization returns zeros past the first binding, silently. Check limits before trusting outputs.
- Known parakeet.js 1.4.4 issues (GitHub PRs, secondary): `backend: 'webgpu'` passes no EP, so a 1.2 GB encoder lands on WASM and fails with std::bad_alloc; `webgpu-hybrid` reported working. `fromHub` upgrades to fp32 on WebGPU, which can fail with "Array buffer allocation failed".

## Sources
- Repo: node_modules/parakeet.js/src/parakeet.js, src/hub.js, src/models.js (cited above)
- https://github.com/microsoft/onnxruntime/issues/33755
- https://github.com/microsoft/onnxruntime/issues/17151
- https://github.com/ysdede/parakeet.js
- https://www.jsdelivr.com/package/npm/parakeet.js
- https://github.com/onnx/onnx/discussions/5407
