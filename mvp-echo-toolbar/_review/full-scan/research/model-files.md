# Model file research (2026-12-15), read-only HF API / GitHub GETs

Sizes are bytes from the HF tree API. "UNKNOWN" = not found or not read.

## (a) CohereLabs/cohere-transcribe-2.0-nano
- Pinned sha d99838e261282b5198596c33d7a106ca66230ff0. Licence Apache-2.0 (HF API cardData). https://huggingface.co/CohereLabs/cohere-transcribe-2.0-nano
- Files: model.safetensors 912,147,414; fp8_scales.safetensors 18,552; tokenizer.json 1,816,684; alignment_tokenizer/tokenizer.json 1,639,617; tokenizer_config.json 4,238; special_tokens_map.json 4,086; chat_template.jinja 1,921; config.json 1,936; processor_config.json 1,187; generation_config.json 250; README.md 38,599; tests/samples.json 427,175; tests/audio/*.wav (28 clips, ~0.3-0.8 MB each); assets/*.png.
- Format: safetensors (transformers, `cohere_asr_v2`). No ONNX.
- Runtime instructions: model card not read in full, so UNKNOWN beyond the transformers tag.

## (a2) rjwittams/cohere-transcribe-2-nano-onnx-q4
- Pinned sha 9cc0018099d977756fb517f2f03c118a7661b661. Apache-2.0. https://huggingface.co/rjwittams/cohere-transcribe-2-nano-onnx-q4
- Files: encoder-fp16.onnx 728,663 + .data 213,176,832; encoder.onnx 863,923 + .data 237,529,088; decoder.onnx 36,711 + .data 54,906,880; decoder.bin 57,731,072; decoder.json 10,956; align.onnx 15,483 + .data 14,466,240; manifest.json 1,291 (sha256 per file); README.md 2,259; .gitattributes 1,738.
- Formats: ONNX graphs with external .data (ORT contrib ops: GroupQueryAttention, MultiHeadAttention, MatMulNBits). decoder.bin + decoder.json = weights in Earshot's hand-written WGSL layout.
- Decoder is NOT missing. decoder.onnx (+.data) is the ORT decoder. decoder.bin is only for Earshot's custom WebGPU decoder (`?decoder=webgpu`).
- Card: "Tokenizer, mel filters and prompt construction live in the app." Runs in-browser on ORT Web (WebGPU, WASM fallback). Card says the WebGPU download is ~286 MB, which matches encoder-fp16 + decoder.onnx + align (no decoder.bin).
- Earshot: https://robert.wittams.com/posts/earshot/ and https://github.com/rjwittams/earshot. Browser app only. No Windows/CPU runtime. Export scripts: export_onnx.py, build_decoder.py, export_webgpu.py, manifest.py.
- Our registry row webgpu-cohere-nano (app/stt/model-registry.json ~l.233-270): statusReason "Needs the Earshot WebGPU decoder, which this version does not include", shortReason "decoder not included", lists no files, says q4 is "about 0.29 GB". WRONG: the decoder is present (decoder.onnx) and the ORT path needs no decoder.bin. The row should say the ORT route is possible and decoder.bin is only needed for the Earshot kernel. The 0.29 GB is consistent with the card. The "files" list can now be filled from the API.

## (b) moondream/parakeet-redux
- Pinned sha 2bf128600aac4b16946f7ed8372e56117fe5e23b. CC-BY-4.0. https://huggingface.co/moondream/parakeet-redux
- Files: model.safetensors 177,774,490; ternary.json 57,970; tokenizer.json 1,159,960; config.json 12,988; README.md 8,832; .eval_results/open_asr_leaderboard.yaml 2,555; .gitattributes 1,519.
- Format: safetensors, 1.58-bit ternary. No ONNX.
- Runtime: Photon only. `pip install moondream` (>=2.4.0), `md.photon("moondream/parakeet-redux", device="cpu")`. Photon CPU kernels: AVX-512 VNNI (x86), NEON (ARM), Metal. The card does not name a Windows CPU path.
- Community ONNX exists (search "parakeet-redux onnx"):
  - eschmidbauer/parakeet-redux-onnx, sha 1c285ba, CC-BY-4.0: encoder-model.onnx 343,841,943 (no .data), decoder_joint-model.onnx 72,552,270, preprocessor.onnx 1,224,294, vad-model.onnx 18,300,687, vocab.txt 93,939, config.json 375, transcribe.py, export_onnx.py. README not read; UNKNOWN whether its weights are the Redux ternary weights or the full-precision v3 weights.
  - mrfakename/parakeet-redux-ONNX, sha 0f1264f, CC-BY-4.0: same encoder (343,841,943) and decoder_joint (72,552,270) sizes, plus decoder_joint-model.int8.onnx 18,221,404; vad-model.onnx; README 1,591 B (not read).
  - Codyfederer/sherpa-onnx-nemo-parakeet-redux, sha 1436e63, CC-BY-4.0: sherpa-onnx-nemo-parakeet-redux.tar.bz2 169,113,813. This is a sherpa archive, but its file names are UNKNOWN until extracted. It is not the 327,703,955 B k2-fsa archive cited in our registry.
- Registry row local-parakeet-redux (~l.449-490) claims: "No CPU build can be downloaded yet", "sherpa-onnx int8 build exists only as a packed archive that has not been mirrored", "No ONNX export exists" (webgpu row ~l.530). The last is WRONG: the eschmidbauer and mrfakename ONNX exports exist (the webgpu row's "no ONNX" is stale). The sherpa claim is partly stale: Codyfederer has a sherpa archive. Licences and sizes must be verified before any mirror.

## (c) Cactus-Compute/whistle and Cactus-Compute/cactus
- whistle pinned sha 88cb00eeb8928ddbcd410b491584f938ba030b07, Apache-2.0. https://huggingface.co/Cactus-Compute/whistle
- Files: whistle.cact 16,919,407; checkpoints/whistle.safetensors 220,618,620; checkpoints/whistle_cq4.safetensors 220,618,364; config.json 603; README.md 1,419.
- Formats: .cact (the packed file, 16.9 MB), safetensors checkpoints (the source). No ONNX.
- Run: card says `pip install -U cactus-compute`, then `import cactus; cactus.transcribe("clip.wav")["text"]`. Input 16 kHz WAV; `cactus-compute[mic]` for other rates or mic. The card does not say how a bare .cact is loaded outside that API.
- Cactus repo (github.com/Cactus-Compute/cactus, Apache-2.0, pushed 2026-11-29): has a Python package, but no GitHub release assets. Native runtimes are on HF under releases/4.0.0: Windows x64 (cactus.exe, libcactus.a, cactus.h), Windows ARM64, Linux x86-64, and WASM (cactus.js, cactus.wasm) for browser and Node. So a Windows CPU binary exists. Whether it loads whistle.cact standalone is UNKNOWN.
- "whistle.js / whistle.pack" Space: not found by search. UNKNOWN.
- Registry local-whistle row (~l.670-707): "Needs the Cactus engine, which this version does not include" and ".cact package is 16.9 MB (verified)". The size claim is CORRECT. The "engine does not exist" claim is OUTDATED: a Windows x64 runner is published, and a WASM build exists for the webgpu-whistle row (loader whistle-js). Verify the .cact load path before any row change.

## (d) FermionResearch/Phonon-2.5-English and mrfakename/phonon-2.5-english-webgpu-weights
- FermionResearch pinned sha da200358d638886bc96c758c672ad5568828b119. Weights CC-BY-4.0, code Apache-2.0. https://huggingface.co/FermionResearch/Phonon-2.5-English
- Files: phonon-2.5-en.fsq 157,616,598; phonon-2.5-en.bps.tar.zst 163,693,770; fermion_container.py 3,915; reference_transformers.py 6,823; packed_manifest.json 507; SHA256SUMS.txt 1,034; config.json 1,174; README.md 3,439; NOTICE 2,657; LICENSE files; card jpg 66,998. No ONNX.
- Format: .fsq (and a .bps.tar.zst copy), read by the authors' Python package (`fermion transcribe phonon-2.5-en`). Card: runs on Apple silicon and Linux/Windows CPUs, no GPU. Tag library: mlx. The CPU path is the Python package; no sherpa export is published.
- mrfakename/phonon-2.5-english-webgpu-weights pinned sha 81c98713568a7d5a7ec8591c2cf18c933bbf961b, CC-BY-4.0. https://huggingface.co/mrfakename/phonon-2.5-english-webgpu-weights
- Files: encoder-model.onnx 41,842,955 + .data 2,435,420,160; encoder-model.fp16.onnx 1,239,032,439; decoder_joint-model.onnx 72,520,894; decoder_joint-model.fp16.onnx 36,269,631; decoder_joint-model.int8.onnx 18,202,001; preprocessor.onnx 1,224,294; nemo128.onnx 137,641; vocab.txt 93,939; config.json 97; README.md 3,634; NOTICE; LICENSE.
- Format: plain ONNX (NeMo TDT), expanded from the .fsq container and NOT quantized back. Card: runs on ORT Python and ORT Web (WebGPU). Demo uses fp16 encoder + fp32 decoder. Verification: fp16+int8 decoder gives 2/4 exact transcripts, so int8 is not safe.
- So an ONNX CPU route exists (ORT CPU was used for the card's checks). It is not sherpa-format.
- Registry local-phonon-2.5-en (~l.534-570): "No CPU build for this app. Phonon's CPU engine is a Python package and no sherpa-onnx export is published." PARTLY WRONG: the ONNX files run on ORT CPU and the card verified them that way. The row should say that the sherpa format is missing, and that ORT CPU needs the mrfakename ONNX (about 2.5 GB for fp32 encoder, 1.24 GB for fp16). The webgpu row's sha (81c9871) and its "fp16 1.26 GB total" are consistent with these files.

## Gaps
- Cohere model card runtime steps: not read.
- Whistle Space and whistle.pack: not found.
- Contents of the Codyfederer sherpa archive and the eschmidbauer/mrfakename READMEs: not read.
- No file was downloaded or hashed.
