# Questions for the Electron lab agent (re: ELECTRON.md)

For the maintainer to relay. Please answer in a table per section, and tag every answer **[M]** measured (say on what machine, OS, build, how many runs), **[D]** documented (link), or **[U]** unverified. Where you measured on Linux, say so: our target is Windows 11 inside a packaged Electron 43 app. Raw measurement files (jsonl/txt) are welcome.

## Our system, so you answer for the right thing
- Electron 43.4 (Node 24), Windows 11, portable exe + NSIS installer, loads the UI from `file://` (no custom scheme), cross-origin isolation OFF today.
- **GPU path:** hidden renderer, `parakeet.js` 1.4.4 on onnxruntime-web 1.24.1, WebGPU "hybrid" (encoder on WebGPU, decoder + mel on single-thread WASM). Works on the maintainer's RTX (Ampere, maxBufferSize 2 GiB): Parakeet v2 fp16 loads in ~4 s from disk, 87 s of speech decodes in 4.7 s.
- **CPU path:** native Windows exes spawned per dictation: sherpa-onnx 2.0.4 offline (Parakeet 110m CTC, Fluid Pro, Redux) and Cactus 4.0 (Whistle). Real-exe check under Wine: RTF about 0.6-1.8, spawn + load 2-9 s per call.
- Live mode today: rolling chunks + stitcher; goal: **speech to typed text lag at or under ~0.5 s, only for models that measure it**; typing into the focused field (no paste).
- Goal: **no large models inside the app, rapid restart.**

## A. Windows GPU / WebGPU states (the matrix we need to be safe on)
For each configuration say: what `requestAdapter()` returns, what fails and how (error text, crash, silent wrong output), what the app should detect, and the recommended action (use / refuse / fall back to CPU). Cite measurements.
1. No GPU or basic display adapter (RDP session, VM, Windows Safe Mode drivers): does Chromium/Dawn expose a software adapter (SwiftShader / WARP)? Is it usable for ASR or must we refuse?
2. Integrated GPU only (Intel UHD / Iris Xe, AMD Radeon iGPU): shared memory limits, `maxBufferSize`, `shader-f16`, your iGPU crash (+3.14 GB then tab crash): exact thresholds and a safe probe.
3. Hybrid laptops (Intel iGPU + NVIDIA/AMD dGPU, e.g. XPS 15 7590 with GTX 1650): which adapter does Electron pick with `powerPreference`? Does the per-app Windows Graphics setting (the `UserGpuPreferences` registry value) fix it for Electron (the exe name is our app, not `chrome.exe`)? Can an installer or the app write it safely at runtime, and does it need a restart of the GPU process?
4. Discrete GPU only (NVIDIA Turing/Ampere/Ada, AMD RDNA): limits and `shader-f16` by generation; VRAM needed for each of our fp16/fp32 graphs.
5. Old/blocked drivers: Chromium GPU blocklist (software GL fallback), `--ignore-gpu-blocklist`, D3D11-only machines, Windows 10 vs 11.
6. Windows on ARM (Snapdragon X): is WebGPU/DirectML/QNN available; do x64 emulated exes (sherpa, Cactus) work and at what speed?
7. Lifecycle: sleep/resume, TDR/device-lost, driver update while running, docking/undocking, external monitor on a different GPU, laptop on battery with GPU power gating. What events do we get (`device.lost`) and how fast can a model be re-created?
8. Electron/Chromium flags that matter (`--enable-unsafe-webgpu`, `--use-angle=d3d12`, `--use-webgpu-adapter`, `--enable-features=Vulkan`): which are required in Electron 43, which are risky.
9. A decision tree you would implement: probe (what, how long), one load test, record a per-machine verdict, when to re-probe. Include the exact fields to persist.

## B. Electron app states on Windows (what breaks outside a dev machine)
10. **Portable exe:** it extracts the whole app (about 700 MB) to `%TEMP%` on every launch. Cost, AV scan impact, and why an installer is better for rapid restart; how do others solve it?
11. **Spawning native exes** (sherpa, Cactus) from the packaged app: effect of Windows Defender real-time scanning on first run, SmartScreen, AppLocker / WDAC / Controlled Folder Access, exes under `%TEMP%` or a read-only asar path; non-ASCII user names or paths, paths over 260 characters, OneDrive-redirected folders, network drives. What do you recommend for where to put binaries and models (`%LOCALAPPDATA%` vs `resources`)?
12. **Low-resource states:** 8 GB RAM machines, low disk space, battery saver, thermal throttling during live decode: measured effects and guards.
13. **Long-running tray app:** memory growth over days, wake from sleep, mic device change/unplug, hotkey taken by another app, multiple instances, update while a model is loading, corrupted or half-downloaded model files, offline first run.
14. **Security/AV:** does keystroke injection (`SendInput`) from an unsigned Electron app trigger AV/EDR or Windows Defender SmartScreen? Do unsigned binaries need code signing for acceptable behaviour; any measured detection reports?

## C. Rapid restart and "no large models in the app"
15. Measure, on Windows if possible: cold start (after reboot, cold disk cache) vs warm start for each runtime (ORT CPU INT8, sherpa, Cactus, ORT-Web WASM, ORT-Web WebGPU): process start, model load, first-decode warm-up. Your server numbers were 0.8-1.2 s load + 1.3-1.8 s warm-up: on which disk/CPU?
16. What actually reduces load time: ORT optimized-model (`.ort`) / saved optimized graph, `enable_mem_pattern`, memory-mapped weights, external-data layout, session options, keeping one persistent `utilityProcess` resident, prewarm after login, unload after idle? Give numbers per technique.
17. Size policy: what size would you ship inside the installer (e.g. a ≤150 MB default such as Parakeet 110m or Whistle 17 MB) vs download on demand with hash check? Which of our models are "too large to bundle" and what is the safest first-run download UX/state machine (resume, verify, fallback to the bundled model)?
18. Your measurements show 38-41x real time for Parakeet v2 INT8 on ORT CPU. **Our real-exe numbers for sherpa (Parakeet 110m, Fluid) are RTF 0.6-1.8 (slower than that by 30-60x)**, although the same family of models. Please explain: what exact CPU, threads (6-8 intra-op?), ORT build/version, graph/quantisation (which INT8 graph, from which HF repo+revision), window length, batching, and is load time excluded? We need to reproduce your speed with the same files. If it holds, the "persistent ORT-node `utilityProcess`" is likely our best CPU path.

## D. Live transcription (<= ~0.5 s lag) and typing
19. Your emit presets give 0.6 s (fast) to 0.9 s (balanced) median delay at a 300 ms step. What would it take to get the delay to ≤0.5 s: smaller step (150 ms?), cache-aware streaming models (Nemotron streaming 0.6B int8 via sherpa, NeMo cache-aware), fewer agreeing decodes, VAD segmentation? Which of your models qualify, with measured numbers and WER at that setting?
20. CPU load and heat of repeated decoding during a 10-minute dictation (utilisation, thermal throttling on the XPS 15), and the cost of re-decoding the open utterance every step.
21. Whistle: you used `cactus-needle` WASM in a Worker and saw 4 hallucinated words on non-speech. We run `cactus.exe` natively (about 0.5 RTF). Which VAD gate (Silero version, thresholds) got zero words on your silence/keyboard/room-noise clips? Does background music trigger it? Any Whistle noise-robustness measurements (music at 20/10/5/0 dB SNR)?
22. Insertion: per target app (Notepad, Chrome textarea, VS Code, Windows Terminal, Word, Slack/Teams, elevated PowerShell): which of keystroke injection, per-utterance paste, or clipboard-with-restore worked, which failed, and how you tag your own synthetic input. Behaviour when the user still holds our global hotkey modifiers (Ctrl+Alt+Shift+Z) when typing starts; UIPI/elevated windows detection.

## E. Models and runtimes we need decisions on
23. **Parakeet.cpp GGUF** for Redux (213 MB) and Phonon (675 MB): official source URLs, licences, Windows binaries, CPU speed, whether it streams. This might be the clean CPU route for Phonon without our hosting any converted files. Did you run either?
24. **Cohere Nano:** you list PyTorch (8-10 GB). The `rjwittams/cohere-transcribe-2-nano-onnx-q4` ONNX (about 290 MB, encoder+decoder.onnx) ran on ONNX Runtime CPU in our probe: did you try it, and what is its latency and WER?
25. **DirectML:** for a GTX 1650-class laptop, does onnxruntime-node + DirectML beat CPU INT8 for Parakeet? You said FP32 graphs are needed: sizes, WER, latency, and DirectML.dll redistribution/licensing.
26. **onnxruntime-node vs sherpa-onnx-node vs our per-call exe:** packaging in electron-builder (`asarUnpack`, size on disk, Node ABI for Electron 43), crash isolation in a `utilityProcess`, how you'd feed raw 16 kHz PCM, and which you would choose for a Windows app that restarts fast. Have you actually loaded either inside a packaged Windows Electron app?
27. **Cross-origin isolation:** with it off, ORT-Web WASM is single-threaded (our case). What do you recommend for an Electron app loading from `file://`: custom scheme with COOP/COEP via `protocol.handle` vs the `--enable-features=SharedArrayBuffer` switch? Measured speed-up for the WASM decode with 4 vs 1 threads?
28. If you were building this app from scratch for Windows: which engine for each situation (no GPU, iGPU, discrete GPU), which models by size, and what is the minimum viable set that gives "works everywhere, restarts fast"?

## How we will use your answers
Anything tagged [M] on Windows becomes evidence in our model registry; [D] and [U] stay labelled and get a test before we rely on them. Please list any measurements you could not run on Windows as an explicit TODO so we can run them with the maintainer's machines.
