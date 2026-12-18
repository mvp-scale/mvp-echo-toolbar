# Lane G handoff (Fluid Mini) - for the captain
Evidence (SwiftShader software adapter, ort-web 1.30.0, NOT a Windows GPU): `results/swiftshader-1.30.0.json`. Rig: `gpu-rig/run.sh <gpu|wasm> [clips]`.
- GPU: encoder+frontend on `webgpu` (device set), decoder+joint `wasm`; ref clip output identical to the Python reference (WER 0, 18 words); silence 0 words. RTF 89 (software). Loader needed no fix.
- Not run: 65 s split path on GPU, fp16 (no shader-f16 here), any real GPU.
- Source for the model: V HF API `mosiah/fluid-speech-mini-onnx-webgpu` rev 4c63803 (non-LFS sha256 hashed from the bytes of the matching cache; git blob oids match the API).

## Files (bytes, sha256)
| key | name | bytes | sha256 |
|---|---|---|---|
| frontendUrl | frontend.onnx | 8697130 | cdbea06631920f25f6183e1389129e9c37106a766c6e130b7f0389b9531b43b7 |
| encoderUrl | encoder.onnx | 498792 | 6d98adba388502d8052004a01dee0f5cd7787860771e3a36cf07432df33d970b |
| encoderDataUrl | encoder.onnx.data (sidecarOf encoder.onnx) | 253676544 | a732a17412a46553c638b1ed02f415d87b796a7f58403ef5a2aeb839d553b827 |
| decoderUrl | decoder.onnx | 24461296 | 9ac7e6c22952c242d56df0992ba19489a05b87a8ed37e23798469b9316099af8 |
| jointUrl | joint.onnx | 11840320 | 2e704908834b9f8cc7db88757b8966bac266e19bc00a527c46e9950281205253 |
| tokenizerUrl | tokenizer.json | 1159959 | 7c200d88ac60da4de246cbd38e981a732f2e82580fdd285cb757d8d1f4af9627 |
| configUrl | config.json | 508 | 0c4d0c84dadc0d439dfe3c843a4b482bf3ebb50421f781fcbafc7236903234f4 |
| melFiltersUrl | mel_filters.npy | 131712 | ce607f7ae1ce68fd01c02e1177fb1d11ee209c6176d35e47011917ca7d9cd4f2 |
Total about 300.5 MB. Full rev: resolve 4c63803 to the 40-char hash via the HF API before pinning.

## Row JSON (GPU), `loader: "fluid-mini"` (captain adds `fluidMini` to webgpu loaders `index.ts`; main-side `webgpu-specs.js` needs a builder that maps every file `key` to `urls[key]`, like `parakeetJs` but with these 8 keys and no encoder/decoder/tokenizer check)
```json
{
  "id": "webgpu-fluid-speech-mini", "engine": "webgpu", "loader": "fluid-mini",
  "status": "available", "label": "Fluid Speech Mini (GPU)", "short": "Fluid Mini",
  "publisher": "FluidVoice", "languages": ["en"], "version": "fp32", "storeKey": "fluidmini-gpu",
  "defaultVariant": "fp32",
  "variants": { "fp32": { "files": [ /* the 8 rows above: name, key, bytes, sha256; encoder.onnx.data has "sidecarOf": "encoder.onnx" */ ] } },
  "loaderOptions": {},
  "requires": { "backend": "webgpu", "shaderF16": false, "minVramMB": null, "ramMB": null, "sherpaMin": null, "maxSingleSeconds": 30 },
  "licence": { "spdx": "CC-BY-4.0", "attribution": "Fluid Speech Mini by FluidVoice (CC-BY-4.0); WebGPU export by mosiah", "url": "https://huggingface.co/mosiah/fluid-speech-mini-onnx-webgpu", "notice": "Credit Fluid Speech Mini by FluidVoice (CC-BY-4.0); export by mosiah." },
  "upstream": { "repo": "mosiah/fluid-speech-mini-onnx-webgpu", "revision": "<40-char hash of 4c63803>" },
  "mirror": null, "measured": null,
  "notes": ["300.5 MB, 4 graphs (chunked conv frontend, encoder, LSTM decoder, joint). Encoder and frontend on WebGPU, decoder and joint on WASM. Single pass capped at 30 s. Verified only on a software adapter (SwiftShader): output identical to the Python reference, WER 0 on the reference clip."]
}
```
Status wording: use whatever the registry's "never run on a real GPU" convention is (Redux GPU row uses `experimental` internally; rule 4 says no "experimental" text on rows, so follow the captain's choice, reason text: "Not yet run on a real GPU in this app; verified only on a software adapter (SwiftShader).").

## CPU row (`loader: "fluid-mini-ort"`, shared core `app/stt/adapters/loaders/fluid-mini-ort.mjs`)
Same 8 files, `storeKey: "fluidmini"`, `requires.backend: "cpu"`. Parity: JS port on onnxruntime-node vs Python reference identical (see README, compare.mjs); ort-web wasm identical on this rig (WER 0, RTF 1.49 on this Linux box, 1 thread; not a Windows number). The CPU loader wiring (main-side adapter index) is the captain's.
