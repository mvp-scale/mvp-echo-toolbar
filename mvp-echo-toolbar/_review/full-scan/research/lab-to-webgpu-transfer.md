# What the local ASR lab learned that transfers to a WebGPU build in Electron

Written 2026-12-17. Read-only synthesis of the lab files plus the repo's own probe log. Nothing was run.

**Tags:** **V** = quoted or stated in a file (path + section given) · **R** = read and derived from those files (reasoning shown) · **A** = assumption, must be probed.

**File keys:** `A1` = `research/asr_results/answers1.md` · `A2` = `.../answers2.md` · `A3` = `.../a3.md` · `Q` = `.../questions-for-electron-lab.md` · `E` = `ELECTRON.md` · `S` = `_review/full-scan/session-handoff-facts.md` · `P` = `_review/full-scan/all-models-plan.md` (our own probes, not the lab) · `Reg` = `app/stt/model-registry.json`. `streaming-asr.md` has no WebGPU content (streaming/VAD only) and `questions2/3.md` only restate our state.

## 0. Bottom line

**The lab measured almost nothing on WebGPU.** Its WebGPU evidence is one Chrome 158 laptop (XPS 15, Intel UHD 630 + GTX 1650): adapter limits, one iGPU load (+3.14 GB, then a tab crash on the second engine), and an FP16 `bad_alloc`. No WebGPU WER, no WebGPU speed, no VRAM figure, nothing in Electron, and **no model was ever loaded on the GTX 1650** (V: A1 §A rows 2, 4; A2 "What fails"). Everything quantitative (speed, WER, memory) is CPU or CUDA on Linux.

**What transfers is the method, not the numbers:** acceptance table (A3 §A.4), the probe/load-test/persist decision tree (A1 §A row 9), the long-audio splitter, the emit policy, the row-state chain, and the "keep one engine warm, load one engine at a time" findings.

**Cheapest candidate the evidence supports:** Redux 4-bit encoder (343.8 MB) + int8 decoder (~18 MB) via parakeet.js on ORT-web native WebGPU EP >= 1.30 — about 362 MB, but it is supported by *our* probes only (WER 0 on one clip, software adapter), not by the lab, and it fails the lab's WER bar by directional numbers (see section 3). The fallback with real-GPU evidence is Parakeet v2 fp16 hybrid (1.25 GB).

## 1. Lab rows -> WebGPU relevance -> size -> evidence -> gap

| Lab row | WebGPU relevance | Size | Evidence | Gap (not tested) |
|---|---|---|---|---|
| **Parakeet v2/v3 in browser, WebGPU hybrid** (`parakeet.js` 1.4.4, Chrome 158, XPS 15) | **Only direct WebGPU row.** Hybrid = encoder on GPU, decoder on WASM (V: A2 §1 row "Parakeet v2/v3 in browser"; our own definition in Q "Our system": "encoder on WebGPU, decoder + mel on single-thread WASM") | Encoder "~2.4 GB listed" (fp32) in A2; FP16 encoder "~1.2 GB", FP32 "~2.4 GB" in A1 §A row 4 (V). Our registry: fp16 encoder 1,238,960,452 B + int8 decoder 8,998,286 B (V: Reg `webgpu-parakeet-0.6b`) | iGPU: `shader-f16` true, `maxBufferSize` 2,147,483,648, +3.14 GB page memory (1 run), tab crashed on 2nd WebGPU engine load; v3 FP16 encoder `bad_alloc` "reported by the maintainer, not reproduced here" (V: A1 §A row 2). "one open-utterance decode took 1-2 s on W" is for WASM/WebGPU unspecified (V: A2 §1) | No WER, no RTFx, no VRAM, variant behind the +3.14 GB not stated (A: fp32), ORT-web version "not recorded" (V: A2 §1). No dGPU load. No Electron. |
| **Parakeet v2/v3 in browser, WASM INT8** (same lib) | Fallback/no-GPU path; also the decoder half of hybrid | INT8 encoder 652,184,014 (v2) (V: A2 §1) | +1.49 GB, load+warm 2.80 s (v3) / 2.97 s (v2), files cached, gauge back to ~0 after release (V: A1 rows 7, 12; E §3.3). 1-2 s per live decode (V: E §1 item 3) | WASM thread scaling 1 vs 4 not measured; cross-origin isolation needed for threads, our `file://` UI has it OFF (V: Q) |
| **Parakeet v2/v3 INT8 CPU** (Python ORT 1.32.0 + onnx-asr 0.13.0, Linux) | **Quality baseline for the acceptance table**, not a WebGPU result. INT8 dynamic-quant graphs on a GPU provider are "untested" (V: A1 §E row 25) | 631 MB v2, 640 MB v3 (V: A1 header) | 37-45x warm; WER v2 1.71%, v3 2.38% on 96 real clips; CUDA FP32 1.70% / 2.02% (V: A2 §1) | Says nothing about fp16 or WebGPU numerics |
| **Parakeet v2/v3 FP32 CUDA** (RTX 3090) | Shows GPU fp32 accuracy parity and that the encoder dominates. Not WebGPU. | 2.4 GB per model (V: A1 header) | 405x/411x/374x at 60/120/180 s; batch-1 live decodes "~50 ms bursts, 4% GPU utilization" (V: A2 §1; E §3.2) | CUDA does not exist in browser/Electron WebGPU; transfers only as "GPU is not needed for speed" (R) |
| **Fluid Pro** (INT8 CPU, FP32 CUDA) | Weak. Lab: CUDA "experimental"; INT8 is not a WebGPU option: our probe P11 shows `MatMulNBits ... Only 4b quantization is supported` on JSEP 1.24.1 (V: P P11). | INT8 817 MB, FP32 2.6 GB (V: A1 header) | CPU 22-26x; WER "0% on synthetic TTS only; not measured on real speech" (V: A2 §1) | No real-speech WER, no WebGPU run. Fluid GPU "never run" (V: S) |
| **Whistle** (`cactus-needle` WASM, Chrome) | **None for WebGPU.** CPU/WASM only; our retired row (V: P §0, `webgpu-whistle` in Reg) | 16.9 MB (V: A2 §1) | load+warm 176 ms; 4 words on non-speech through the energy gate (V: A2 §3) | No WER recorded; music test declined (V: A3 §11) |
| **Redux / Phonon / Fluid Mini / 110M CTC / Cohere Nano** | **Never run by the lab** (V: A2 "Corrections" 1; A3 §C = PENDING/not approved). Lab only lists publisher sizes | Redux packed 213,319,296; Fluid Mini ~298 MB; Phonon q4_k 675 MB; Cohere q4 ~0.29 GB (V: A3 §C table; Reg for Cohere) | none from the lab | Everything. All sub-1 GB WebGPU candidates are untested by the lab. |
| **Lab method assets** | Fully transferable | n/a | Acceptance table A3 §A.4; probe tree A1 §A row 9; snap-20 splitter (0/45 deletions) A2 §4 Q8; LocalAgreement code A2 §2; row-state chain A3 §A.2 | Untested on Windows (V: A3 TODO 3) |

## 2. Questions answered

**Which rows used WebGPU, with which library/version/precision?**
- Only `parakeet.js` 1.4.4 in Chrome 158, "pulls its own ONNX Runtime Web; version not recorded" (V: A2 §1). Our app uses ORT-web 1.24.1 with the same library (V: Q "Our system"; S). Precision of the lab's WebGPU run is not recorded; the lab only lists FP16 ~1.2 GB / FP32 ~2.4 GB downloads (V: A1 §A row 4). Encoder-only on GPU is the "hybrid" definition (V: A2 §1; Q).
- Hybrid on the iGPU: +3.14 GB; "cause (unreleased GPU/shared-RAM buffers) is unproven" (V: A1 row 2). E §3.4 adds "on an integrated GPU the weights live in shared system RAM that a page cannot read" — a lab inference, tagged R.

**Measured speed / WER / memory per WebGPU row:** none for speed or WER. Memory: +3.14 GB page memory, one run. Our own (not lab) number: Parakeet v2 fp16 "loads in ~4 s from disk, 87 s of speech decodes in 4.7 s" on the maintainer's RTX Ampere (V: Q "Our system", our claim, not the lab's). Note the lab's CPU INT8 does 87 s in ~2.2 s (R: 38-41x), i.e. the RTX Ampere hybrid is **not faster** than warm CPU INT8 for batch-1 (R; different machines).

**Failure causes recorded:**
1. iGPU second-engine load crashed the tab (cause unproven) — A1 §A row 2.
2. FP16 encoder `bad_alloc` on iGPU session creation — A1 §A row 2 (maintainer-reported).
3. Chrome picked Intel adapter for all three `powerPreference` values until the Windows per-app graphics setting was changed; then NVIDIA — A1 §A row 3. Electron/registry/runtime-write untested.
4. ORT 1.32 rejected symlinked external-data files; each `.onnx` needs its `.data` as a real file beside it (Linux, CPU) — A2 §5.
5. Not lab but ours and WebGPU-specific: JSEP 1.24.1 fails a Conv on Redux and `MatMulNBits` int8 on Fluid; native WebGPU EP 1.31.1 passes Redux (V: P P10, P11).

**Recipes and sizes (WebGPU-relevant, our registry, V: Reg):** Parakeet v2 fp16 = 1,238,960,452 + 8,998,286 + 10,409 B (~1.25 GB); fp32 = 41.8 MB + 2.44 GB `.data` + 9 MB; int8 encoder 652 MB. Phonon fp16 1.31 GB total. Redux 4-bit encoder 343,841,943 + int8 decoder 18,221,404 (V: P §2 row `webgpu-parakeet-redux`). Fluid Pro fp32 2.67 GB. Cohere q4 ~0.29 GB.

## 3. Lowest-resource configuration the evidence supports

Lab acceptance table (A3 §A.4): load from installed location, **0 words on silence/noise**, 20 s clip **WER <= 5%** (lab real baselines 1.7-2.4%; 4% suggested [A]), deterministic, 3-min clip within budget, offline restart, switch away/back returns memory to ~baseline, failure shows reason. Live gate: <= 0.5 s first text (V: S).

| Rank | Config | Download | Memory | What supports it | Fails or unknown |
|---|---|---|---|---|---|
| 1 (smallest) | **Redux 4-bit encoder + int8 decoder**, parakeet.js, ORT-web native WebGPU EP >= 1.30, hybrid | ~362 MB (R: 343,841,943 + 18,221,404) | VRAM unknown; ~2x less weight than fp16 v2 (R) | WER 0 on the 6.6 s reference clip on SwiftShader (RTF 68); also WER 0 via parakeet.js + ORT-web 1.24.1 **wasm** at RTF 0.67 (V: P P5, P10). Redux 4-bit pooled WER **0.062** on 81 words via sherpa CPU, vs 110M 0.160, Fluid int8 0.099 (V: P P18, "directional only") | 6.2% > the lab's 5% bar (R; 81 words, weak). Archive README quotes English WER 13.86% int8 vs 7.62% fp32 (V: P P4, on an unspecified set). No real GPU. Needs ORT-web upgrade (open decision, A/B on his GPU; V: S). Lab never ran Redux. |
| 2 (proven on a real GPU) | **Parakeet v2 fp16 encoder + int8 decoder**, parakeet.js 1.4.4, ORT-web 1.24.1 JSEP, hybrid | 1.25 GB | A: VRAM ~ weights + activations; not measured. iGPU path blew +3.14 GB of shared RAM | Registry status `ready`, "real dictations in logs", works on RTX Ampere (V: S; P §3 row `webgpu-parakeet-0.6b`). Lab CPU/CUDA WER for v2 is 1.70-1.71% (V: A2) | No WER on WebGPU/fp16 itself; fp16 vs fp32 numerics not scored (A). v3 FP16 `bad_alloc` on iGPU (V: A1). |
| 3 (smaller still, unproven) | Parakeet v2 **int8** encoder on WebGPU | 652 MB | unknown | none | Lab: INT8 dynamic-quant on a GPU provider "untested" (V: A1 row 25); JSEP rejects int8 MatMulNBits for Fluid (V: P P11) so likely fails (A). Do not plan on it. |
| 4 | Cohere Nano q4 (ORT-web), encoder fp16 | ~0.29 GB | unknown | Graphs create in ORT-web 1.24.1 wasm; CPU WER 0 on a clip; pooled 0.062 (V: P P12, P18) | Needs a new Earshot-port loader (W9, not built); GQA/MHA on WebGPU EP is A (V: P §3) |

**One-line recommendation:** best low-cost WebGPU candidate is **Redux 4-bit (~362 MB) on the native WebGPU EP >= 1.30**, but ship nothing until the maintainer's L4 GPU-lab A/B proves WER <= 5% and silence = 0 words on a real GPU; until then Parakeet v2 fp16 (1.25 GB) is the only WebGPU row with real-GPU evidence. (R)

## 4. Gaps the lab did NOT test (probe on Windows/Electron)

1. **Any WebGPU WER/speed/VRAM.** Run each row in the `--gpu-lab` mode (P §L4) on the 3090 desktop and the GTX 1650 XPS 15: warm RTF, load ms, WER on the 96-clip real set (or eval-v1), peak GPU process memory and `nvidia-smi` VRAM (WebGPU exposes none) (A1 §A row 4; P L4).
2. **Electron adapter selection** on hybrid laptops: `powerPreference` is ignored by Chromium on Windows (U/community; A1 row 3). Test the `UserGpuPreferences` registry value for our exe name, runtime write, restart need (A1 TODO 7).
3. **Electron flags** (`--enable-unsafe-webgpu`, `--use-angle=d3d12`, etc.): "I did not test any flag in Electron 43" (V: A1 row 8). Chrome needed none.
4. **iGPU/second-engine crash:** reproduce in Electron; confirm one-engine-at-a-time with real session disposal and a probe sentinel (A1 rows 2, 9). Software/fallback adapter must be refused (A1 row 1).
5. **fp16 vs fp32 accuracy** on the same clips for v2 (and v3 `bad_alloc`).
6. **ORT-web JSEP 1.24.1 vs native WebGPU EP >= 1.30** A/B per row (P W10); Redux only works on the latter.
7. **Device lost, sleep/resume, TDR, docking, re-creation time** (A1 row 7).
8. **`file://` and cross-origin isolation OFF:** hybrid decoder+mel run single-thread WASM (V: S); measure the cost and the 4-vs-1 thread gain if COOP/COEP via `protocol.handle` is adopted (A1 row 27).
9. **Silence/noise proof on GPU models:** lab proved 0 words only for Parakeet CPU/CUDA behind an energy gate (RMS 0.012); `loudnoise` passes the gate (A2 §3). Not run on fp16/WebGPU.
10. **Live gate on WebGPU** (<= 0.5 s first text): lab live tuning is only parakeet-v2 CPU INT8 step 300 ms (A2 §4 Q7). Hybrid decode re-run cost on a real GPU is unmeasured.
11. **Cold start:** reboot/cold disk cache, Defender first-open scan of a 0.4-1.25 GB model, `%LOCALAPPDATA%` and long/non-ASCII paths (A1 rows 10, 11; A3 TODO 2).
12. **Large-file staging:** ORT-web loads files >1 GB into `new ArrayBuffer` falling back to `WebAssembly.Memory` (R: P P9); the 2.44 GB fp32 route and the Fluid 2.59 GB graph are the risk, not `maxBufferSize` (P P8). The fp16 1.24 GB encoder is also over 1 GB.

## 5. Transferable items (use as-is)

- Acceptance checklist A3 §A.4 (10 checks + input-format + result stamping).
- Probe -> load test (30 s limit, "probe started" sentinel) -> persist per machine -> re-probe on driver/ORT/crash change: A1 §A row 9.
- Row-state chain: `absent -> downloading -> verifying hash -> unpacking -> spawn check -> loading -> warm decode -> silence proof -> ready`, with build id stamped: A3 §A.2.
- Recorded-mode splitter: single pass <= 60 s, else <= 20 s windows cut at quietest 200 ms in last 3 s; 0/45 deletions: A2 §4 Q8.
- Emit policy (LocalAgreement k/hold): A2 §2. Delay scales with decode step; on a hybrid with 1-2 s decodes a k=3-4 preset will miss 0.5 s (R: E §3.3).
- Warm persistent engine, one resident model, release on switch: A3 §E row 13; A1 row 12.
