# All models: make every row run, and prove it

2026-12-15 · planning only, no repo code changed · **V** = verified by a probe in this session (Linux box, Wine 9.0, Electron 43.4.0 headless) · **R** = read in code/docs/model cards · **A** = assumption, with the probe that settles it.
Probe files live outside the repo: `/tmp/probe-*` (sherpa v2.0.4, Redux, Cohere q4, Cactus, splits, eval set), scripts in `/tmp/probe-scripts/`, venv `/tmp/probe-venv` (onnx 1.23.2, onnxruntime 1.32.0, onnx-asr 0.13.0).

## 0. Bottom line

- **Every CPU model runs on CPU.** 110m, Fluid, Redux (two builds), Whistle and Cohere each transcribed the reference clip on this box with WER 0 (V, §1). Phonon is the exception: the conversion method works on two graphs with the same structure as Phonon's (V), but the full Phonon run still needs its 2.5 GB download (W4).
- **Every GPU row except Whistle has a real path.**
  - Redux needs ORT-web's native WebGPU EP (version 1.30 or later). The JSEP bundle the app ships fails on a Conv kernel (V).
  - The Cohere graphs load in our ORT-web 1.24.1 (V).
  - Fluid and Phonon work with parakeet.js (V, through a proxy run).
  - Whistle has no WebGPU build anywhere (V/R): the row should be retired, not left labelled "unavailable".
- **Seven registry reasons are wrong and two are stale** (§2 last column).
- **The biggest win for live dictation is keeping the model loaded.** A new process per dictation costs 1.5-6 s, against 0.2-1.1 s for a warm decode (V, §4).

## 1. What the probes proved (this session)

| # | Probe | Result | Proves |
|---|---|---|---|
| P1 | `npm run wine-check`, bundled sherpa 1.12.23 | `PASS local-fast load=4988ms rtf=0.76 wer=0.00`. `PASS local-fluid-speech-pro load=10679ms rtf=1.90 wer=0.00`. CONTROL-OK: the wrong cwd fails | Baseline for both CPU rows (V) |
| P2 | sherpa **v2.0.4** win-x64 no-tts (sha256 `1499cb2e…` = GitHub digest) under Wine, the app's own loader args | local-fast OK 5180 ms, WER 0. Fluid OK 13663 ms, WER 0. **Fluid with the wrong cwd also OK**: v2.0.4 resolves `.data` against the model file, not the cwd | Drop-in upgrade. It also removes the 0xc0000409 cwd bug class, so the wine-check negative control must change (W1) (V) |
| P3 | v2.0.4 `--help` (Linux build) and `objdump` of the exe | Every flag we use is still there: `--encoder/--decoder/--joiner/--tokens/--model-type/--nemo-ctc-model/--num-threads`. New flags: `--cohere-transcribe-{encoder,decoder,language,use-punct}`. The exe imports only `onnxruntime.dll` (ORT 1.28.2) plus the MSVC/UCRT DLLs, the same imports as the bundled exe | Drop-in = 3 files: exe, onnxruntime.dll, onnxruntime_providers_shared.dll. `cargs.dll` and `sherpa-onnx-c-api.dll` are imported by neither exe (V; check other users before deleting them) |
| P4 | k2-fsa `sherpa-onnx-nemo-parakeet-tdt-0.6b-redux-int8.tar.bz2` (sha `6f76c0ff…` = digest), extracted | `encoder.int8.onnx` 652,282,360 / `decoder.int8.onnx` 11,845,274 / `joiner.int8.onnx` 6,355,277 / `tokens.txt` 93,939. Runs under Wine on 1.12.23 (8.1 s) and 2.0.4 (7.0 s), WER 0 | Redux CPU with today's `sherpa-transducer` loader, unchanged (V). The archive README says English WER is 13.86 % at int8 and 7.62 % at fp32 (R) |
| P5 | `mrfakename/parakeet-redux-ONNX@0f1264f3`: 4-bit MatMulNBits encoder, 343,841,943 B, single file | Through onnx-asr on ORT CPU: WER 0. Through **the app's parakeet.js 1.4.4 + ORT-web 1.24.1 (wasm, in Node)**: WER 0, RTF 0.67 | The Redux ONNX export is correct, and so is the parakeet-js loader path for it (V) |
| P6 | Split the onnx-asr layout into sherpa layout (`/tmp/probe-scripts/split-*.py`): decoder_joint → decoder + joiner, plus encoder metadata | Redux 4-bit split: WER 0 under Wine on 2.0.4 and on 1.12.23. **NeMo-export split** (Fluid `decoder_joint-model.int8`): WER 0 on 2.0.4. Phonon's `decoder_joint-model.onnx` has the same node list and tensor names as Fluid's and splits cleanly | **Phonon CPU method is proven** on two graphs with the same structure (V). The full Phonon run is pending its download |
| P7 | Fluid int8 onnx-asr files (external `.data` for encoder and decoder) through parakeet.js + ORT-web 1.24.1 wasm | WER 0, RTF 0.92 | Fluid fits parakeet.js's fixed decoder dims (640×2), its vocab of 8193 and its TDT durations. `encoderDataUrl`/`decoderDataUrl` + `filenames` work (V) |
| P8 | Graph inspection (python onnx) | Fluid fp32 encoder: 620 initializers, **largest tensor 16 MiB** ([4096,1024] fp32), all in `encoder-model.onnx.data`. The referenced bytes end at 2,443,915,264 of 2,594,971,648, so the last 151 MB is never referenced. Phonon fp32 encoder: 612 initializers, 2,435,420,160 B, opset 17 (same size as the Parakeet v2 fp32 data) | The 2 GiB `maxBufferSize` is **not** a risk: buffers are per tensor (V). The real risk is staging the 2.59 GB file in renderer memory (A, see §5) |
| P9 | Code read | The store joins `parts` into one file and serves it at one URL (model-store.js:183, 416). ORT-web 1.24.1 loads files over 1 GB into `new ArrayBuffer(size)`, falling back to `WebAssembly.Memory` (wasm-utils-load-file.ts:40-59) | "parakeet.js takes one `encoderDataUrl`" is a non-issue for us (R) |
| P10 | Electron 43 + SwiftShader WebGPU (`/tmp/probe-scripts/elab`), the app's parakeet.js, Redux ONNX | ORT-web 1.24.1 JSEP: load OK, then **`[Conv] FILTER_IN_CHANNEL should be equal to DATA_CHANNEL`**. 1.31.1 JSEP: same failure. **1.31.1 `ort.webgpu.bundle.min.mjs` (native WebGPU EP): WER 0** (RTF 68 on the software adapter). The Redux demo Space uses `onnxruntime-web@1.30.0/dist/ort.webgpu.min.mjs` (R) | Redux GPU needs the native WebGPU EP (V). A software adapter catches real EP kernel bugs without a GPU (V) |
| P11 | Same rig, Fluid int8 on JSEP 1.24.1 | Session fails: `MatMulNBits … Only 4b quantization is supported` | The GPU route for Fluid must stay fp32 or an fp16 we produce, never the int8 files (V) |
| P12 | Cohere q4 `rjwittams/…@9cc0018` (manifest sha256s match) | ORT-web 1.24.1 **wasm creates both sessions** (contrib ops GQA/MHA/MatMulNBits/SimplifiedLayerNorm). ORT CPU 1.32 greedy decode: numpy port of Earshot's log-mel + `mel_filters.bin`, 6-token prompt `[13764,7,4,5,221,62]` (verbatim, en), EOS 3. **WER 0**; encoder 0.41-0.89 s, decoder 0.20-0.41 s for 6.6 s of audio (8/4 threads) | "Decoder not included" is wrong, and Cohere runs on CPU today without a sherpa upgrade (V) |
| P13 | sherpa Cohere nano CLI (`.github/scripts/test-offline-cohere-transcribe-2.0-nano.sh`) | `--tokens --cohere-transcribe-encoder=cohere-encoder.int8.onnx --cohere-transcribe-decoder=cohere-decoder.int8.onnx --cohere-transcribe-language=en`. The nano runtime (`6c0b71b`, PR #4481) landed **after** v2.0.4, in a 40-commit gap | The sherpa route needs a build after v2.0.4 (V). Whether v2.0.4 runs nano anyway is A: the 516 MB archive was over this session's budget |
| P14 | Cactus 4.0.0 (`Cactus-Compute/cactus@d5ad8824`, Apache-2.0). `windows-x86_64/cactus.exe` is 1,618,944 B (sha `3727bc70…`) and imports only WS2_32, KERNEL32 and UCRT | **Under Wine:** `cactus.exe --model whistle.cact --audio ref.wav --audio-language en` exits 0 with one stdout JSON line `{"text","language","ttft_ms","decode_tps"}`. WER 0, 3.0 s wall. Linux native: 2.46 s. `--serve` refuses a speech-only model ("no model loaded") | Whistle CPU works with a bare `.cact` (V) |
| P15 | Cactus **WASM** (`cactus.js` + `cactus.wasm`, 1.2 MB) in Node, loaded once through `_cactus_load` / `_cactus_transcribe` | Load 49 ms. Ref clip 1.2 s (RTF 0.18), WER 0 | A warm Whistle path with no exe (V) |
| P16 | Sizes | `whistle.cact` = **16,919,407 B** (downloaded, sha `b6e02f04…`). The repo also holds two 220.6 MB safetensors checkpoints, so the repo total is about 458 MB | **16.9 MB is right.** "~700 MB" does not match the HF file list (V/R) |
| P17 | sherpa-onnx-node 2.0.4 (npm, N-API; `sherpa-onnx-win-x64` is 24.5 MB unpacked), recognizer kept loaded, 4 threads | 110m: load 1.29 s, decode 0.21 s. Fluid: 1.41 s / 1.10 s. Redux 4-bit: 1.01 s / 0.58 s. Silero VAD (643,854 B, sha `9e2449e1…`): 6.6 s of audio in 42 ms, one segment 0.36-6.27 s | Persistent engine plus VAD, measured (V) |
| P18 | Eval set: ref clip + 2 FLEURS en clips from `CohereLabs/…/tests` (42 s, 81 words), pooled WER, warm, 4 threads | 110m 0.160 · Fluid int8 0.099 · Redux k2-int8 0.074 · **Redux 4-bit split 0.062** · Cohere q4 0.062 · Whistle 0.185 | Directional only (81 words, simple normaliser). W2 builds the real set |
| P19 | Other | Node `zlib` has zstd but **no bzip2** (V). The v2.0.4 websocket server has **no `--host`** flag; it was added after v2.0.4 (#4517) (V). "fusor-ai": no HF org, no HF search hit, no GitHub repo (V; need a link) | Mirror extracted files rather than extract `.tar.bz2` at install; persistence goes through the addon, not the server |

## 2. Per-row make-it-work matrix

Effort: S ≤ 0.5 day, M ≤ 2 days, L > 2 days. "Files" lists sources pinned to a revision; every sha256 below comes from a download or a manifest.

| Row | What makes it run | Real blocker now | Effort | Registry text |
|---|---|---|---|---|
| local-fast | sherpa 1.12.23 today. v2.0.4 identical (P2) | none | S (keep) | OK |
| local-fluid-speech-pro | Today's `sherpa-transducer` + `cwd`. Passes both sherpa versions (P1, P2) | Windows evidence only (§6). Int8 word drops (#4509) are export-side; measure on eval-v1 | S | "not yet tested" is stale: the Wine evidence exists |
| local-parakeet-redux | Option A: the k2 int8 archive (P4), mirrored as 4 plain files. **Option B (recommended):** the 4-bit ONNX split for sherpa (P6): encoder 343,842,196 · decoder 47,254,067 · joiner 25,297,630 · tokens 93,939. Faster (warm RTF 0.099 vs 0.115) and more accurate (P18; README fp32 7.62 % vs int8 13.86 %). No loader change. CC-BY-4.0, credit Moondream, mark "converted by MVP-Echo" | publish our files (D3) | M | **Wrong**: a CPU build exists and runs |
| local-phonon-2.5-en | `mrfakename/phonon-2.5-english-webgpu-weights@81c9871`: fp32 encoder graph + `.data` (2.44 GB) + `decoder_joint-model.onnx`, then our split + metadata (P6) → `sherpa-transducer`. Then a quantised candidate: MatMulNBits 4-bit or int8 with the convs kept fp32 (sherpa #4510), chosen by eval-v1 WER. CC-BY-4.0 + exporter NOTICE | Full run (2.5 GB download) · publish (D3) | M | **Wrong**: "no CPU build for this app"; the method is proven |
| local-cohere-nano | **Now:** the ORT route (P12): q4 `encoder.onnx`+`.data` (237,529,088, `e16816f2…`) and `decoder.onnx`+`.data` (54,906,880, `2de24f54…`), CohereLabs `tokenizer.json`@d99838e, Earshot `mel_filters.bin` (131,584 B, Apache-2.0). Run through the shared Earshot-port loader on a CPU backend (W9). **Later:** sherpa after v2.0.4 with the flags in P13, if its RTF beats ORT | none for the ORT route. The sherpa route waits for a release (A: v2.0.5) | M (with W9) | **Wrong as a CPU blocker** (true only for the sherpa route) |
| local-whistle | New `cactus` loader: bundled `cactus.exe` 4.0.0 (P14) and `whistle.cact`@88cb00e (16,919,407, `b6e02f04…`). Args `--model --audio --audio-language en --threads N`, parse the JSON line. Warm mode: `cactus.wasm` in a utilityProcess (P15). Apache-2.0 for both | none (D2) | S-M | Stale: the engine exists |
| webgpu-parakeet-0.6b | today (R: ready, real dictations in logs) | re-verify after any ORT bundle switch (W10) | S | OK |
| webgpu-fluid-speech-pro | parakeet-js fp32 as registered (P7, P8). Option: our fp16 encoder (about 1.3 GB), which also drops the 151 MB unreferenced tail, for 4-8 GB GPUs | L4 run on the 3090. Memory for the 2.59 GB buffer is A | S + L4 | "needs ≥ 8 GB" is A until the lab measures it |
| webgpu-phonon-2.5-en | parakeet-js, fp16 encoder (1,239,032,439, `9a53f3ac…`) + **fp32 `decoder_joint-model.onnx`** (72.5 MB), as the card's demo does | L4 run | S + L4 | **Wrong decoder**: the card shows int8 + fp16 gives only 2/4 exact transcripts |
| webgpu-parakeet-redux | parakeet-js: `encoder-model.onnx` (343,841,943, `ade2c65c…`) + `decoder_joint-model.int8.onnx` (18,221,404, `a3d6e48b…`) + `vocab.txt` (`d5854467…`). **ORT-web native WebGPU EP ≥ 1.30** (P10) | ORT bundle switch (W10), gated by v2/Fluid/Phonon lab results | M | **Wrong**: "no WebGPU build exists" |
| webgpu-cohere-nano | New `earshot` loader: port `src/{asr,decode,features,tokenizer}.ts` from `rjwittams/earshot` (Apache-2.0, TS). ORT path only (`decoder.onnx`); `decoder.bin` is needed only for Earshot's own WGSL decoder. `encoder-fp16` on shader-f16 GPUs. Keep `cross_k`/`cross_v` on the GPU (`preferredOutputLocation`) | GQA/MHA on the WebGPU EP is A (Earshot ships ORT-web 1.31.1, R) | M | **Wrong**: "decoder not included" |
| webgpu-whistle | No WebGPU build exists: Cactus 4.0.0 ships native + `wasm` + `wasm-component` (CPU) only, and the blog says "runs on the CPU" (V/R). The registry note "community whistle.pack + ONNX (verified)" was not found on HF (V search) | true blocker | — | **Retire**: "Whistle runs on CPU only; use the CPU row" (D2) |

## 3. CPU strategy (first-class): runtime, Windows command, source

One native runtime covers five of the six models: **sherpa-onnx** (ORT inside: 1.23.2 at 1.12.23, 1.28.2 at 2.0.4). Whistle uses Cactus. Cohere uses ORT until the next sherpa release.

| Model | CPU-capable? (source) | Our Windows run | Verified from |
|---|---|---|---|
| Parakeet 110m CTC | yes | `sherpa-onnx-offline --nemo-ctc-model --tokens` → later sherpa-onnx-node `OfflineRecognizer{nemoCtc}` | P1, P2, P17. Context7 `/k2-fsa/sherpa-onnx` (nodejs-examples/test-offline-transducer.js, c-api offline-asr.dox) |
| Fluid Speech Pro | yes: the card lists "CPUs, with onnx-asr or sherpa-onnx" (huggingface.co/FluidVoice-Labs/fluid-speech-pro-onnx) | `--encoder --decoder --joiner --tokens --model-type=nemo_transducer` | P1, P2. Context7 `/k2-fsa/sherpa-onnx` (nemo_transducer; the `tdt` in `url` metadata) |
| Parakeet Redux | **CPU-first.** Its card says Photon runs "113× real time on eight x86 CPU cores", but Photon's x86 kernel is AVX-512 VNNI (huggingface.co/moondream/parakeet-redux), which many consumer Intel CPUs lack. So we use ORT, through sherpa | as for Fluid | P4, P6, P18. huggingface.co/eschmidbauer/parakeet-redux-onnx (4-bit MatMulNBits, "same model, not a re-quantization") |
| Phonon 2.5 English | **CPU-first.** The official route is `pip install fermion-research` and `fermion transcribe phonon-2.5-en` on Linux/Windows CPUs (huggingface.co/FermionResearch/Phonon-2.5-English). That is Python + torch, which we cannot bundle. The ONNX export was verified on ORT CPU by its author (card) | as for Fluid, after our split | P6. huggingface.co/mrfakename/phonon-2.5-english-webgpu-weights |
| Cohere Transcribe 2 Nano | yes | ORT: the Earshot-port loader on CPU. sherpa route: P13 flags, after a release | P12, P13. github.com/rjwittams/earshot `scripts/check_onnx.py` (the reference CPU decode we ported) |
| Whistle | yes, CPU only | `cactus.exe --model whistle.cact --audio <wav> --audio-language en --threads N` (or WASM, warm) | P14, P15. huggingface.co/Cactus-Compute/whistle, huggingface.co/Cactus-Compute/cactus/tree/main/releases/4.0.0, `cactus.h` |

## 4. Optimisation for our use case: VAD and live text

| Lever | Evidence | Setting to adopt (then confirm with §4 protocol) |
|---|---|---|
| **Keep the model loaded** | Cold spawn vs warm decode on the 6.6 s clip (Linux native; the sweep was noisy because a SwiftShader job ran alongside). 110m: about 1.8 s per spawn vs 0.21 s warm. Redux 4-bit: about 2.6-4.6 s vs 0.58 s. Fluid: 4-7 s vs 1.1 s. Under Wine, 110m spends 5 s per spawn (P1, P17) | sherpa-onnx-node 2.0.x in an Electron `utilityProcess`, recognizer created once at selection (the load proof = create + 1 s warm decode). Not the websocket server (no `--host` in 2.0.4, P19). Whistle: `cactus.wasm` in the same host (P15). Cohere: ORT session kept in the worker |
| Threads | Warm decode ms by thread count 1/2/4/8/12. 110m: 300/200/210/200/170 (flat from 2). Redux 4-bit: 1470/1100/580/580/580. Fluid: 3050/2400/1100-1600/1400-1670/1300-1630 (P17). ORT's own default is one thread per physical core, and its spin-wait is on by default (Context7 `/websites/onnxruntime_ai`, threading.html) | Default 4. Pick per row and machine with the protocol below. Turn spinning off where the API exposes it (an idle tray app must not spin: A for sherpa's config, available for our ORT sessions) |
| Quantisation | Redux: 4-bit exact (0.062) beats k2 int8 (0.074) and is faster (P18). Phonon: the card shows fp16 + int8 decoder at 2/4 exact. JSEP refuses 8-bit MatMulNBits (P11) | CPU: 4-bit MatMulNBits where the weights allow it, int8 with fp32 convs otherwise (sherpa #4510). GPU: fp16 encoder + fp32 decoder on shader-f16, fp32 otherwise |
| ORT session options | Context7 `/websites/onnxruntime_ai`: graph-optimizations (offline-optimized model cuts session creation, but is tied to the hardware); WebGPU EP: `preferredOutputLocation:'gpu-buffer'`; `enableGraphCapture` only for static shapes | CPU: `ORT_ENABLE_ALL` (default); offline-optimized cache only after a measured win. WebGPU: native EP (P10); keep encoder outputs on the GPU for Cohere (Earshot does, R); graph capture **off** (variable-length audio) |
| VAD / endpointing | Silero VAD 42 ms for 6.6 s (P17). sherpa defaults: threshold 0.5, min_silence 0.5 s, min_speech 0.25 s, max_speech 20 s; past max_speech it relaxes the thresholds to force a split (Context7 `/k2-fsa/sherpa-onnx`, silero-vad-model-config.cc, vad-stream-state.cc). Redux README: split long audio "at silences into 15-20 s chunks, never fixed windows" (R) | CPU live path: mic → Silero VAD → decode each segment on the warm recognizer → commit text. Replace the fixed-window chunk + overlap-dedupe stitcher. Start at min_silence 0.3 s and max_speech 15 s (10 s for Fluid). Tune with the protocol |
| Partial text | All six models are offline. Whistle also has a streaming API (`cactus_stream_transcribe_process`, `--audio-stream`, P14). A true streaming sherpa model exists ("unified-en", R research) but is not in the registry | Re-decode the growing segment every 0.8-1.0 s (110m costs about 0.03 s per second of audio, Redux about 0.09 s). Commit at VAD end. Whistle: its streaming API |
| Latency targets | none recorded today | First partial ≤ 0.8 s after speech onset. Final text ≤ 0.5 s after VAD end-of-speech (plus the min_silence hangover). Warm RTF ≤ 0.3 CPU, ≤ 0.1 GPU |

**Benchmark protocol (`scripts/bench-cpu.mjs`, W6).**
- **Conditions:** idle machine. Model × threads {1,2,4,6,8,physical} × 5 runs, median.
- **Metrics:**
  - cold load ms
  - warm RTF pooled over eval-v1
  - live simulation: eval-v1's 2-min clip fed at 1× through VAD + partials; time to first text and end-of-speech → final
  - peak RSS
  - CPU % while idle between dictations
- **Selection:** the smallest thread count within 10 % of the best warm RTF. Write it to `loaderOptions.numThreads` with its evidence.
- **Where it runs:** dev box (native + Wine), Windows CI, the maintainer's PC (through Self-test).

## 5. Test strategy

| Layer | Where | What it runs | Catches | Rows |
|---|---|---|---|---|
| L1 unit/e2e | Linux, `npm run gate` | exists | logic, IPC, registry lint | all |
| **L1.5 Node ORT-wasm conformance** (new) | Linux + ubuntu CI | The app's own `parakeet-js.ts` / `earshot.ts` loader code on `ort.node.min.mjs` wasm, eval-v1, WER (P5, P7, P12 prove the method) | Wrong files, graph/opset, decoder dims, tokenizer or prompt bugs, for every GPU row without a GPU | parakeet-js + earshot rows ≤ about 1.3 GB (fp32 2.6 GB rows: A, wasm heap) |
| L2 Wine CPU conformance | Linux | `npm run wine-check`, extended: (a) any CPU loader, not only sherpa (cactus); (b) eval-v1 pooled WER; (c) negative control **by version**: on ≥ 2.0.4 it asserts the load works from the wrong cwd (P2) | Windows-exe flag and format errors | every CPU row incl. Whistle, Phonon, Cohere-CPU |
| L2w Windows CI CPU check (new) | windows-latest | Same runner code, native Windows (no Wine). Later also `sherpa-onnx-win-x64` loaded by Node | DLL search, paths, real Windows behaviour | every CPU row |
| L3 real-Electron app check | Linux | exists (`npm run app-check`) | UI, IPC, switching | all |
| **L3s SwiftShader real-model** (new, nightly) | Linux / ubuntu CI | Real model files through the real worker on the software adapter (P10, P11) | EP kernel failures: the JSEP Conv bug, 8-bit MatMulNBits | small GPU rows (Redux 344 MB, Cohere 292 MB, v2 int8). RTF about 68, so one clip per row |
| **L4 GPU lab** | the maintainer's Windows GPU PC | below | real WebGPU: memory, f16, speed | every GPU row |
| L5 in-app Self-test | any user PC | one pass/fail line per installed row, using the L4/L2 runners | this PC | installed rows |

**L4 GPU lab, concretely.**
- **Form:** lab mode in the same build, `"MVP-Echo Toolbar.exe" --gpu-lab [--rows id,id] [--ort jsep|webgpu-ep] [--store <app store, read-only>] [--out lab-report.json]`. The same exe, Electron, flags, worker and loaders as the app, so it cannot drift. It uses its own userData `%LOCALAPPDATA%\MVP-Echo-Lab` and its own model cache, with no tray and no hotkeys. Dev form: `npm run gpu-lab`. The CI build artifact is the lab.
- **Main side** (new `app/main/lab/gpu-lab.js`, about 200 lines). Per row:
  1. Ensure the files through the real installer (sha256 checked).
  2. Serve them from the real loopback model server.
  3. Build the spec with `webgpu-specs.buildLoadSpec`.
  4. Load hidden `lab.html` with the requested ORT bundle.
  5. Collect the report; print one line `LAB PASS|FAIL <row> …`; append the JSON.
- **Renderer** (new Vite entry `app/renderer/lab.html` + `lab/lab-main.ts`, about 150 lines):
  1. `probeBackend`, then the adapter `info`, `shader-f16`, `maxBufferSize` and `maxStorageBufferBindingSize`.
  2. Arm `device.lost`.
  3. `InferenceOrchestrator.initialize(spec)` on the real `inference-worker.ts`, then warmup.
  4. Transcribe the eval-v1 clips; WER by `app/shared/eval.js`; collect worker and ORT error lines.
- **One JSON per row:**
  - `{row, variant, ort, electron, chrome}`
  - `adapter{vendor, architecture, description}`, `shaderF16`, `limits`
  - `files[{name, bytes, shaOk}]`
  - `loadMs`, `warmupMs`, `perClip[{ms, rtf, wer}]`, `pooledWer`, `rtfWarm`
  - `ortErrors[]`, `deviceLost`
  - `gpuProcessMem` (`app.getAppMetrics()`), `vramMB` (from `nvidia-smi --query-gpu=memory.used` when present; WebGPU exposes no VRAM)
  - `driver` (`app.getGPUInfo('basic')`)
- **ORT A/B:** each row runs once on the 1.24.1 JSEP bundle and once on the ≥1.30 WebGPU EP bundle (both built into the lab), which settles W10 by evidence.

**Seams to factor out so the app, lab, CI and Self-test share code:**
1. `app/main/model-ipc.js` ensure+spec → `app/main/model-runtime.js` `ensureAndSpec(rowId, variant)`.
2. New `app/renderer/app/webgpu/run-row.ts` `runRow(spec, clips, orchestratorFactory) → report`, used by the lab page and by Self-test.
3. The pure scorer in `scripts/wine-check.mjs` (`wer`, `normalizeText`, `wavSeconds`) → `app/shared/eval.js` plus the eval-v1 manifest.
4. New `app/stt/cpu-runner.js` `runCpuRow(row, clips, {spawnImpl|session})`, used by wine-check, the Windows CI check, the model-selection proof and Self-test.
5. The ORT bundle choice in one place: the `vite.config.ts` alias plus `ort-wasm.ts` `ORT_WASM_FILES` per bundle.

**CI** (`.github/workflows/model-conformance.yml`, manual + nightly):
- **Job A**, windows-latest: L2w for every CPU row, with model files in `actions/cache` keyed by the sha256 list.
- **Job B**, ubuntu-latest: L1.5 for GPU rows, and L3s for the small ones.
- **Job C:** an attempt at SwiftShader WebGPU on windows-latest. A: whether Electron's Windows SwiftShader adapter appears; drop the job if it does not.

**Big-file risks.**
- Fluid fp32: one 2.59 GB `ArrayBuffer` in the renderer, plus wasm-heap staging during session creation. Per-tensor buffers are only 16 MiB (P8). Mitigation: our fp16 encoder (1.3 GB). The lab records `gpuProcessMem` and `vramMB`.
- Phonon fp16: 1.24 GB, the same size class as the v2 fp16 that already runs (R).
- On SwiftShader `maxBufferSize` is 1 GiB (P10), which does not matter at 16 MiB tensors.

## 6. What "tested" means

- **Evidence rule.**
  - A row may be `ready` only with an `evidence` record in the registry (this replaces `measured: null`). Fields: `{layer, date, commit, runtime+version, machine, loadMs, rtfWarm, pooledWer, words, reportSha256}`.
  - **CPU rows** need an L2 Wine PASS **and** an L2w Windows PASS.
  - **GPU rows** need an L4 report from a real adapter (not `swiftshader`), with no device loss.
  - **Thresholds** on eval-v1 (about 300 words): `pooledWer ≤ row.maxWer` (default 0.15; 110m 0.20; Whistle set from its first measurement), a non-empty transcript on every clip, and warm RTF ≤ 0.5 CPU / ≤ 0.3 GPU.
  - A row that is not `ready` is `blocked` with a `statusReason` and a `blockerSource` (a URL or a probe id), or `retired`.
- **Status and picker.**
  - The `experimental` status and its wording go.
  - The picker shows `ready` rows as selectable; `blocked` rows show their true reason.
  - Self-test (L5) adds a per-PC line: "works on this PC" or "failed here: <reason>".
  - A registry test enforces the rule, so no `ready` without evidence, and no `blocked` without a source.
  - "Tested" in any report means a report line exists; nothing else counts.

## 7. Ordered work list

All workers are Sonnet. Run items in sequence where their files overlap.

| # | What | Files (owner) | Test | Machine |
|---|---|---|---|---|
| W1 | sherpa **v2.0.4 drop-in**: exe (renamed) + `onnxruntime.dll` + `onnxruntime_providers_shared.dll`, sha256s `e97b78c3…`/`422d776a…`/`0190137d…`; `sherpaMin` 2.0.4; wine-check negative control made version-aware | `sherpa-onnx-bin/*`, `scripts/wine-check.mjs`, `test/wine-check.test.mjs` | `npm run wine-check` PASS for both rows; unit tests | Linux + Wine |
| W2 | **eval-v1** (ref clip + LibriSpeech test-clean about 2 min, CC-BY-4.0, + one 2-min concatenation) and the shared scorer | `test/fixtures/eval-v1/*`, `app/shared/eval.js`, wine-check imports | unit; wine-check pooled WER | Linux |
| W3 | **Whistle CPU**: `cactus` loader (exe per dictation), bundled `cactus-bin/cactus.exe`, registry files, NOTICE, `extraResources`; wine-check accepts non-sherpa loaders | `app/stt/adapters/loaders/cactus.js`, `cactus-bin/`, `package.json` build, registry row | L1 loader tests; L2 PASS | Linux + Wine |
| W4 | **Conversions + mirror**: `scripts/convert/onnxasr-to-sherpa.py` (both decoder_joint styles, metadata, optional quant, provenance sha) → Redux 4-bit sherpa, Phonon sherpa (fp32 + a quant candidate), optionally Fluid fp16 GPU; `mirror-model.mjs` "derived" provenance | `scripts/convert/*`, `scripts/mirror-model.mjs`, registry rows local-parakeet-redux and local-phonon | L2 on eval-v1 (Phonon needs the 2.5 GB download) | Linux + Wine |
| W5 | **Registry truth pass + evidence schema**: fix the 7 reasons; Redux/Phonon-GPU/Cohere file lists; retire webgpu-whistle; `evidence`/`blocked`/`blockerSource`; picker wording | `app/stt/model-registry.{json,js}`, `test/model-registry.test.js`, `model-catalog-view.ts` | gate | Linux |
| W6 | **Bench harness** (§4 protocol) | `scripts/bench-cpu.mjs` | runs on 3 machines | Linux, Wine, Windows |
| W7 | **Persistent CPU engine + VAD live path**: sherpa-onnx-node in a utilityProcess, Silero VAD segments, partial re-decode; Cactus WASM in the same host; the exe stays as fallback until L2w passes | new `app/main/cpu-engine-host.js`, `app/stt/adapters/local-session-adapter.js`, live stitcher | L1; L3 Linux (`sherpa-onnx-linux-x64`); L2w Windows (A: N-API addon under Electron on Windows) | Linux + Windows CI |
| W8 | **GPU lab + L1.5 + L3s + CI**, plus seams 1-5 of §5 | `app/main/lab/*`, `app/renderer/lab*`, `run-row.ts`, `cpu-runner.js`, `model-runtime.js`, workflow | L1.5/L3s on Linux; lab artifact | Linux, CI, maintainer's PC |
| W9 | **Cohere loader** (Earshot port, ORT): `earshot.ts` + `webgpu-specs` builder; the same code on a CPU backend for local-cohere-nano. NOTICE for the Earshot code and assets | `app/renderer/app/webgpu/loaders/earshot.ts`, `app/stt/adapters/loaders/webgpu-specs.js`, assets | L1.5 WER (P12 numbers as reference); L4 | Linux, maintainer's PC |
| W10 | **ORT-web bundle switch** to the native WebGPU EP (≥1.30) **if** the L4 A/B shows v2/Fluid/Phonon no worse; enables Redux GPU | `vite.config.ts`, `ort-wasm.ts`, `test/ort-assets.test.mjs`, `package.json` | L3s + L4 A/B | Linux, maintainer's PC |
| W11 | **Self-test (L5)** in Settings on top of `run-row`/`cpu-runner` | `SettingsPanel.tsx`, IPC | L1, L3 | Linux + maintainer's PC |

Not verified, and owned by the items above:
- the full Phonon run (W4)
- Fluid fp32 and Phonon fp16 on real WebGPU, Cohere on the WebGPU EP, VRAM (W8/W9)
- whether v2.0.4 runs Cohere nano (the 516 MB archive; W9 decides between the ORT and sherpa routes)
- sherpa-onnx-node under Electron on Windows (W7)
- SwiftShader on Windows CI (W8)

## 8. Decisions only the maintainer can make

1. **CPU engine.** Upgrade to sherpa v2.0.4 now (W1, a drop-in), then move to a persistent sherpa-onnx-node + Silero VAD host for live dictation (W7). *Recommend yes:* it is the measured 2-10× latency win (P17).
2. **Whistle.** Bundle Cactus 4.0.0 (1.6 MB exe + 1.2 MB WASM, Apache-2.0) as a second CPU runtime, and **retire** the Whistle GPU row as "no WebGPU build exists". *Recommend yes / yes.*
3. **Our own model files.** Publish derived, attributed files on our GitHub release mirror (Redux 4-bit sherpa split, Phonon sherpa split/quant, the extracted k2 files, Earshot assets) rather than extracting `.tar.bz2` at install time. Node has no bzip2, so that would mean a new dependency plus a 0.3-0.6 GB decompress per install. *Recommend yes.*
