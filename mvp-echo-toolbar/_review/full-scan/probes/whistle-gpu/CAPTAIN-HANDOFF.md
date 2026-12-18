# Lane D handoff: Whistle GPU (captain wires these; lane D touched none of them)

## 1. Registry row (new; `webgpu-whistle` stays retired). Sizes and sha256 are from the HF API, rev 14fc92cb09ad5c271fe9a4ec4be70274790050d2 (V)
```json
{
  "id": "webgpu-whistle-gpu",
  "engine": "webgpu",
  "loader": "whistle-js",
  "status": "ready",
  "statusReason": null,
  "label": "Cactus Whistle (GPU)",
  "short": "Whistle",
  "publisher": "Cactus Compute",
  "languages": ["en"],
  "version": "whistle-onnx-14fc92c",
  "storeKey": "whistle-gpu-onnx",
  "defaultVariant": "fp16",
  "variants": {
    "fp16": { "files": [
      { "name": "whistle.pack", "key": "packUrl", "bytes": 17015856, "sha256": "1edf33dcf5772dad142d6f19571371f98999053a7a3b4397364bea0d8f4679d0" },
      { "name": "encoder_fp16.onnx", "key": "encoderUrl", "bytes": 1073459, "sha256": "9a98be964ecdff42adfa00256432efed180440a81d4768206ce27f25df71b116" },
      { "name": "decoder.onnx", "key": "decoderUrl", "bytes": 423496, "sha256": "d2309759f3db92a23cefb8265132b744dd7ca602cb9c30902451a8b2587d3a75" } ] },
    "fp32": { "files": [
      { "name": "whistle.pack", "key": "packUrl", "bytes": 17015856, "sha256": "1edf33dcf5772dad142d6f19571371f98999053a7a3b4397364bea0d8f4679d0" },
      { "name": "encoder.onnx", "key": "encoderUrl", "bytes": 526519, "sha256": "feda0a9192f65921a30f94d37bcfce533a2545a1fc3415639ae83aeee4800ae4" },
      { "name": "decoder.onnx", "key": "decoderUrl", "bytes": 423496, "sha256": "d2309759f3db92a23cefb8265132b744dd7ca602cb9c30902451a8b2587d3a75" } ] }
  },
  "loaderOptions": {},
  "requires": { "backend": "webgpu", "shaderF16": null, "minVramMB": null, "ramMB": null, "sherpaMin": null },
  "licence": { "spdx": "Apache-2.0", "attribution": "Whistle by Cactus Compute (Apache-2.0); ONNX export, pack and JS by mrfakename (Apache-2.0)", "url": "https://huggingface.co/mrfakename/whistle-ONNX", "notice": "Ship the Apache-2.0 licence and NOTICE (see app/renderer/app/webgpu/loaders/whistle-vendor/NOTICE)." },
  "upstream": { "repo": "mrfakename/whistle-ONNX", "revision": "14fc92cb09ad5c271fe9a4ec4be70274790050d2" },
  "mirror": null,
  "measured": null,
  "notes": ["Encoder on WebGPU, decoder on WASM (fp32). The three files are 18.5 MB (fp16) or 18.0 MB (fp32); no .onnx.data is downloaded, the loader expands whistle.pack in memory (about 36 MB fp16 encoder + 73 MB decoder). GPU passes are capped at 30 s. The loader mutes digital silence and room hiss itself, because Whistle rescales every clip to RMS 0.1."]
}
```
Store paths: the files live flat in the model store (`name` is the file name); no `parts`. If the store needs the HF path, it is `onnx/<name>` for graphs and `whistle.pack` at the repo root.
`measured` (SwiftShader only, never claim as GPU): see section 4. Do not mark fp16 `ready` on evidence from this box: fp16 was NOT run (no shader-f16 here). Set `measured` for fp32 only, or keep `status` per your rule.

## 2. `app/renderer/app/webgpu/loaders/index.ts`
Already imports `whistleJs` from `./whistle-js` and registers `'whistle-js': whistleJs`. No change.

## 3. `app/stt/adapters/loaders/webgpu-specs.js` (captain's; the stub there still refuses)
Replace the `'whistle-js': stub(...)` entry in `SPEC_LOADERS` with:
```js
const whistleJs = {
  name: 'whistle-js',
  runtime: true,
  build(row, variant, files, urlFor) {
    const urls = {};
    for (const f of files) if (f && f.key) urls[f.key] = urlFor(f);
    if (!urls.packUrl || !urls.encoderUrl || !urls.decoderUrl) {
      return { ok: false, code: 'not-installed', error: 'model files missing for: pack, encoder or decoder' };
    }
    return { ok: true, spec: { modelId: row.id, loader: 'whistle-js', variant, urls, loaderOptions: row.loaderOptions || {} } };
  },
};
// SPEC_LOADERS: 'whistle-js': whistleJs,
```
The loader reads `spec.variant` ("fp16" | "fp32"); fp16 on a backend or adapter without shader-f16 returns `{ok:false, code:'model-unavailable'}`, so the picker must pass `fp32` there (the existing fp16 probe does that for other rows).

## 4. Results (all SwiftShader/software, ORT-Web 1.30.0 `/webgpu` bundle, Electron 43; NOT a Windows GPU)
| check | result | tag |
|---|---|---|
| pack sha256 | equals published `1edf33dc...` | V |
| pack.js rebuild vs published `.onnx.data` | **NOT byte-exact** (card claim is wrong): about 82 % of fp32 words differ, rounding only, worst tensor max abs diff / max abs ref 9.8e-7 (encoder), 1.4e-6 (decoder); fp16 encoder within fp16 rounding | V measured |
| real loader, pack-built weights, WASM | pooled WER 0.160 (ref 0, a 0.095, b 0.262), identical to published-data run in ort-ab; RTF 0.11-0.17 | V (SwiftShader host CPU) |
| real loader, WebGPU encoder on SwiftShader | same WER 0.160; encoder EP `webgpu`, decoder `wasm`; RTF 1.45-1.86 (software GPU, no speed meaning) | V (software) |
| silence 3 s | 0 words (old rig gave 2 words; fixed by the loader's gate) | V |
| 42 s clip (2 windows, 30 s cap) | WER 0.210 over 81 ref words, 83 hyp words | V |
| sessions created one at a time | max concurrent `create` = 1 | V |
| WASM decoder | 15-30 ms/step (steps 31-142) | V (host CPU, single thread) |
| fp16 path | NOT run: SwiftShader has no shader-f16; loader refuses with `model-unavailable` (checked) | V refusal only |
| Float16Array in Electron 43 | not checked; node 22 test used the vendored f32->f16 fallback | A |

Rig: `_review/full-scan/probes/whistle-gpu/run.sh <gpu|wasm> <fp32|fp16> [clips]` (bundles the real loader with esbuild).
Needs his GPUs: fp16 encoder correctness and speed, real load ms/RTF, XPS UHD 630 / GTX 1650 memory, AMD (none).
