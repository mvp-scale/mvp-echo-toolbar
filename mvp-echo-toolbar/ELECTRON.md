# Optimizing each runtime for the Electron dictation app (Windows 11)

Scope: how each runtime/model in this lab should be hosted, tuned and tested inside an Electron app that pastes text into other applications. Written from this lab's measurements plus vendor docs; nothing here was run inside Electron (the real app is on another machine).

**Evidence tags:** **[M]** measured in this lab · **[D]** stated in documentation (linked in Sources) · **[U]** unverified: a design inference or community report, test before relying on it.

## 1. Bottom line

1. **Primary path: ONNX Runtime CPU, INT8, in an Electron `utilityProcess`** (parakeet-v2 default, v3 for multilingual). It is the only path measured end to end here: ~38-41x real time, 1.71% WER on 96 real clips (v2) [M]. `onnxruntime-node` ships CPU binaries for Windows x64 [D].
2. **GPU on Windows is DirectML, not CUDA.** `onnxruntime-node` prebuilt CUDA is Linux x64 only; DirectML is Windows x64 only [D]. The lab's CUDA numbers (RTX 3090) do **not** transfer to a laptop GPU. Whether these models run well on DirectML is untested [U].
3. **Browser WASM is the fallback, not the primary.** It works (+1.49 GB RAM, 2.8-3.0 s load) but a decode of an open utterance took 1-2 s on the test laptop, which misses the live first-text and staleness gates [M].
4. **Do not ship WebGPU as a default.** On hybrid-GPU laptops Chromium may pick the integrated GPU; the integrated GPU crashed the tab and failed an FP16 allocation here [M].
5. **Live text must be append-only**: insert only the words the emit policy has released, never the changing preview (section 4).
6. **Biggest gap:** the native CPU path was measured on a Linux VM (i9-13900K guest, 8 threads), never on the Windows laptop. Section 6 lists what to measure there first.

## 2. Runtime-by-runtime summary

| Runtime | Host it as | Key optimization | Lab evidence | Verdict for Electron |
|---|---|---|---|---|
| Parakeet v2/v3 ONNX INT8, CPU | `onnxruntime-node` in `utilityProcess` | 6-8 intra-op threads; windows <= 20 s snapped to silence | ~38-42x; WER v2 1.71%, v3 2.38% [M] | **Primary** |
| Parakeet / Fluid Pro, CUDA FP32 | Not via `onnxruntime-node` on Windows [D] | Use DirectML EP, or a native sidecar | RTX 3090: ~470x batch-1, 1,039-1,227x batched [M] | Server/Linux only; Windows needs DirectML test [U] |
| Parakeet INT8, browser WASM | `onnxruntime-web` in a Worker, cross-origin isolated | Local wasm files, `numThreads`, one engine resident | +1.49 GB, 2.8-3.0 s load, 1-2 s per live decode [M] | Fallback |
| Parakeet WebGPU hybrid | `onnxruntime-web/webgpu` | Pin the discrete GPU; check adapter | iGPU: +3.14 GB then tab crash; FP16 `bad_alloc` [M] | Avoid by default |
| Whistle (16.9 MB) | `cactus-needle` WASM in a Worker | VAD gate before decoding | Hallucinated 4 words on non-speech [M] | Lightest; needs a non-speech guard |
| Fluid Pro ONNX | Same as Parakeet CPU | Use the `clean` graph for fillers | CPU 21-26x on 25 s clips, ~0.8 GB int8 [M] | Slower than Parakeet; optional |
| Redux / Phonon GGUF (parakeet.cpp) | Native sidecar process | Bind to 127.0.0.1; one request at a time | 213 MB / 675 MB downloads; **not run** | Candidate lightweight; untested |
| Fluid Mini ONNX | Custom runner | n/a | 302 MB; **not run** | Candidate lightweight; untested |
| Cohere Nano (PyTorch) | Python sidecar | n/a | **not run**; ~8-10 GB image | Poor fit for Electron |

## 3. Details per runtime

<details><summary><b>3.1 Parakeet INT8 on CPU (primary)</b></summary>

- **Process model.** Run inference in `utilityProcess.fork(...)`, not the main process or renderer. Electron documents the utility process for CPU-intensive and crash-prone work and lets it talk to a renderer over `MessagePort` [D]. Pass audio frames to it over a `MessageChannelMain` port; keep the main process free for window and insertion work.
- **Threads.** On the 16-vCPU lab host, INT8 throughput rose from ~19x (2 threads) to ~30x (4) to ~34-42x (6-8); at 12-16 threads results became erratic (20-44x) [M]. Start with `min(8, logicalCores / 2)` and re-measure on the target laptop, because that plateau is for one machine.
- **Long audio.** Single pass up to 60 s, then windows of <= 20 s snapped to quiet gaps: 0 of 45 sentences deleted. Windows near 30 s lost sentences (4 of 45) [M]. Keep this rule.
- **Latency profile.** On CPU the encoder is 93-97% of time; decode is 2-7% [M]. Tuning the decoder gains little; thread count and window size matter.
- **Loading.** Preload at app start and keep one session warm: server load 0.8-1.2 s plus a warm-up call of 1.3-1.8 s [M]. Models are pinned by Hugging Face commit in the lab; ship the weights inside the installer or a first-run downloader with a hash check [U].
- **Native module packaging.** `onnxruntime-node` carries `.node` binaries; unpack them from the asar archive in your packager config (e.g. `asarUnpack`) [U]. Confirm the Windows x64 binary loads in a packaged build.
- **Accuracy.** v2: 1.71% (CPU INT8) vs 1.70% (CUDA FP32) on real speech, so INT8 costs nothing measurable [M]. v3: 2.38% vs 2.02% [M].
</details>

<details><summary><b>3.2 GPU on Windows (replaces "CUDA")</b></summary>

- `onnxruntime-node` prebuilt support: CPU on Windows/Linux/macOS x64, **DirectML on Windows x64 only**, **CUDA on Linux x64 only** (the page's footnote says CUDA 11.8; it may lag current releases) [D]. DirectML runs on DirectX 12 GPUs, including an integrated or GTX-class laptop GPU [U].
- The lab's INT8 models are dynamically quantized for CPU. GPU providers normally want FP32/FP16 graphs, so a DirectML path needs the FP32 weights and a fresh WER and latency run [U].
- Do not expect the RTX 3090 numbers on a laptop. This lab's live decodes were ~50 ms bursts every 300 ms (4% GPU utilization) [M]; the CPU path may already be fast enough for dictation, which would make a GPU path unnecessary.
- If you need CUDA on Windows, the alternative is a native sidecar (for example parakeet.cpp GGUF CUDA) [U].
</details>

<details><summary><b>3.3 Browser WASM (fallback)</b></summary>

- **Cross-origin isolation is required for multi-threading**: ONNX Runtime Web enables threads only when the browser supports them and `crossOriginIsolated` is on [D]. In Electron, serve the UI from a custom scheme and set `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: require-corp` on the responses. Electron's `protocol.handle` returns a `Response`, so headers can be set there; the scheme must be registered with `protocol.registerSchemesAsPrivileged` before `ready`, and only once [D]. The docs also show `protocol.registerSource` with a `headers` option; check it exists in your Electron version before using it [U].
- **Local files.** Point `ort.env.wasm.wasmPaths` at bundled wasm files, and keep the JS bundle and wasm from the same build [D]. This lab already serves ORT wasm locally.
- **Threads.** `numThreads` defaults to the smaller of half of `hardwareConcurrency` and 4 in browsers; `1` disables threading [D]. The test laptop has 16 logical cores, so the default is 4 [D, inferred]. Measure 4 vs 6 vs 8 on the target [U].
- **Proxy worker.** `ort.env.wasm.proxy` cannot be used with the WebGPU EP or in a CSP-restricted environment [D]. Run the engine in your own Worker instead (this lab does).
- **CSP.** WebAssembly needs `'wasm-unsafe-eval'` in `script-src` [U].
- **Memory.** One engine resident at a time; real session disposal on release. Measured +1.49 GB (v2 and v3 WASM) and the gauge returned to 0.00-0.02 GB after release [M].
- **Latency.** 1-2 s per open-utterance decode on the test laptop [M]. Mitigate with a larger step (500 ms), fewer re-decodes, and the append-only policy, but do not expect to hit the 800 ms first-text gate.
</details>

<details><summary><b>3.4 WebGPU</b></summary>

- **Adapter choice.** On the XPS 15 7590 (Intel UHD 630 + GTX 1650), `requestAdapter` returned the Intel adapter for `default`, `low-power` and `high-performance` until `chrome.exe` was set to High performance in Windows Graphics settings; afterwards it returned NVIDIA/Turing [M]. Community reports say Chromium on Windows ignores `powerPreference` [U]; this matches what was measured.
- **For the Electron app:** set the preference for the packaged exe (Windows Graphics setting; an installer can write the per-app preference registry value [U]) and query the adapter at startup. Refuse WebGPU when the adapter is not discrete, or `maxBufferSize` is below what the model needs (2 GiB on both adapters here [M]).
- **Memory.** Page memory is not the whole cost: on an integrated GPU the weights live in shared system RAM that a page cannot read. A full Preload crashed the tab at the second WebGPU engine [M]. Load one at a time; never preload.
- **Not validated:** no model has been loaded on the GTX 1650 yet [M]. The FP16 encoder gave `bad_alloc` on the iGPU [M].
- **Fit:** the 2.4 GB Parakeet encoder is not "lightweight"; skip unless a small WebGPU model appears.
</details>

<details><summary><b>3.5 Whistle (16.9 MB, WASM)</b></summary>

- Smallest download by far. In the lab it produced 4 words on non-speech clips [M], which is unacceptable for append-only pasting.
- Add a speech gate before decoding: the segmenter already never decodes buffers without speech energy, but Whistle's output on noise still needs a check. A neural VAD such as Silero (2.2 MB) is the usual fix [U, not tried here]. Verify with the lab's silence, keyboard and room-noise clips; the target is zero words.
- Re-run the emit tuning for it; the presets were tuned on Parakeet only (section 4).
</details>

<details><summary><b>3.6 Fluid Pro, Redux, Phonon, Fluid Mini, Cohere</b></summary>

- **Fluid Pro** (ONNX): same hosting as Parakeet CPU. It was slower on CPU (21-26x vs 37-45x for Parakeet on 25 s clips) [M]. The `clean` graph removes fillers and repetitions; it is CPU-only here. Its CUDA path is experimental [M].
- **Redux packed GGUF (213 MB) and Phonon Q4_K (675 MB)** use parakeet.cpp: a native binary, so host as a sidecar child process, bound to 127.0.0.1 with a per-launch random token [U]. The lab's parakeet.cpp server handles one request at a time, so live mode needs a bridge that is not built [M]. Not run.
- **Fluid Mini** (302 MB ONNX) needs a custom runner; not run.
- **Cohere Nano** needs PyTorch (about 8-10 GB image); not a fit for a desktop installer. Earshot is its browser route; not run.
</details>

## 4. Live text: what to insert and when

- **Never insert the preview.** A streaming engine revises its guess as audio arrives. The standard approach is to release a word only after consecutive decodes agree on it (LocalAgreement, from ufal/whisper_streaming) [D]. This lab implements it as `k` agreeing decodes with an optional hold-back.
- **Tuned presets** (`bench/emit_tune.mjs`; 32 real clips, 2,415 words; native CPU parakeet-v2, step 300 ms) [M]:

| Preset | k / hold | Median delay | Emitted WER | Contradicted per 100 words |
|---|---|---|---|---|
| fast | 3 / 0 | ~0.6 s | 3.11% | 7.9 |
| **balanced (default)** | 4 / 0 | ~0.9 s | 2.73% | 5.7 |
| safe | 5 / 1 | ~1.5 s | 2.48% | 4.3 |
| sentence | pause only | ~3.1 s | 1.82% | 0 |

  More agreeing decodes beat holding words back at the same delay. "Contradicted" words stay in the field because they cannot be retracted. Limits: one model, read speech, one run per clip; `k` counts decodes, so delay scales with the decode step. Re-tune for the Electron decode cadence and for each model.
- **Command line and terminals:** use `sentence`. Backspace-based correction is unsafe there; one open-source dictation app hit exactly this and moved to one paste per utterance [U, community issue].
- **Insertion mechanics** [U, from community projects; test on your target apps]: snapshot the target window at session start and re-check focus before every insert, stop inserting if focus moved; paste for long text and keystroke injection for incremental text; if using the clipboard, snapshot and restore it and skip the restore if the user copied something new; tag your own synthetic input so your hotkey listener ignores it; always keep a fallback so the transcript is never lost.
- **Punctuation and case** differ from the final decode in ~2 places per 100 words and cannot be repaired after pasting [M].

## 5. Packaging and security checklist

- Register the custom scheme privileged, before `ready`, once; serve the app via `protocol.handle` and block path escapes (the Electron docs show the check) [D].
- Set COOP/COEP on every response of that scheme if any browser engine uses threads [D].
- Keep inference out of the main process (`utilityProcess`) and talk over `MessagePort` [D].
- Bundle ORT wasm files locally (no CDN); this keeps the app offline-capable [D].
- Unpack native addons from asar; verify a packaged Windows build loads `onnxruntime-node` [U].
- Bind any sidecar server to loopback only, with a random token [U].
- Release engines when idle; keep at most one large engine resident [M].

## 6. What to measure first on the Windows laptop (not yet done)

1. Native CPU INT8 in a `utilityProcess` on the XPS 15: RTFx at 4/6/8 threads, first-text and staleness with the balanced preset, peak RSS.
2. Packaged-build smoke test: `onnxruntime-node` loads from an unpacked asar.
3. DirectML on the GTX 1650 with FP32 weights: only if (1) is too slow. One engine, one run, with the user watching.
4. Whistle with a VAD gate on the non-speech clips (zero words target).
5. Re-run `bench/emit_tune.mjs` with event logs captured from the Electron path, per model.

## Sources

- Electron `protocol` API (`registerSchemesAsPrivileged`, `handle`, `registerSource`): https://github.com/electron/electron/blob/main/docs/api/protocol.md
- Electron `utilityProcess` and process model: https://github.com/electron/electron/blob/main/docs/api/utility-process.md · https://github.com/electron/electron/blob/main/docs/tutorial/process-model.md
- Electron MessagePorts: https://github.com/electron/electron/blob/main/docs/tutorial/message-ports.md
- ONNX Runtime Node.js support table: https://onnxruntime.ai/docs/get-started/with-javascript/node.html
- ONNX Runtime Web env flags (`numThreads`, `proxy`, `wasmPaths`): https://onnxruntime.ai/docs/tutorials/web/env-flags-and-session-options.html
- ONNX Runtime WebGPU EP: https://onnxruntime.ai/docs/tutorials/web/ep-webgpu.html
- LocalAgreement policy: https://github.com/ufal/whisper_streaming
- NeMo cache-aware streaming (lookahead/chunk trade-off): https://github.com/nvidia-nemo/speech/blob/main/tutorials/asr/Streaming_ASR_Pipelines.ipynb
- Community reports used only as [U]: Chromium ignoring WebGPU `powerPreference` on Windows (https://issues.chromium.org/issues/40268366, https://github.com/mlc-ai/web-llm/issues/609); dictation insertion approaches (https://github.com/misiekhardcore/whisper-anywhere/issues/47, https://github.com/negentropi/roma-just-talk/pull/36, https://github.com/amaldevice/kanso-dictate/issues/43).
- Lab data: `results/emit-tune-cpu-v2-s300-32clips.txt`, `results/e1-threads-cpu-int8.jsonl`, README.md verified-status section.
