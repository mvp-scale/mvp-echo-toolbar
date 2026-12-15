# Model landscape, December 2026 (open-weight, local STT)

Snapshot: 2026-12-15. Leaderboard data: Open ASR Leaderboard `latest` = version **12-12-2026** (Verified: queried the Space's gradio API, `open weights` rows only, 9-set English average; Cohere's card says the board was v1.18.0 on 2026-12-04). Marks: **V** = Verified (page/API fetched today), **NF** = Not found (not stated in anything fetched; no gap filled from memory). Nothing was run; no app code touched.

Caveats that change decisions:
- Leaderboard RTFx is measured on a **1xH200 GPU** (V, Cohere card) so it ranks models, it says nothing about laptop-CPU speed. CPU speed for every model here: **NF** unless stated.
- Leaderboard WER is the 9-set average (7 public + 2 private sets). Vendor numbers use other sets (e.g. Phonon 4.82 = 7 sets) and are not comparable.
- Leaderboard sources: https://huggingface.co/spaces/hf-audio/open_asr_leaderboard (V via `hf-audio-open-asr-leaderboard.hf.space/gradio_api`). Licences/dates/params: `huggingface.co/api/models/<id>` (V).

## 1. The maintainer's five (core), verified

| | Cohere Transcribe 2 Nano | Fluid Speech Pro | Parakeet Redux | Phonon 2.5 English | Cactus Whistle |
|---|---|---|---|---|---|
| URL | huggingface.co/CohereLabs/cohere-transcribe-2.0-nano V | huggingface.co/FluidVoice-Labs/fluid-speech-pro V | huggingface.co/moondream/parakeet-redux V | huggingface.co/FermionResearch/Phonon-2.5-English V | huggingface.co/Cactus-Compute/whistle V |
| Publisher | Cohere Labs | FluidVoice-Labs (fine-tune of NVIDIA v3 + Moondream Ultra) | Moondream | Fermion Research | Cactus Compute |
| Release (HF created) | 2026-12-04 (paste "Dec 7": no; community q4 ONNX is 12-08) | 2026-10-30 (ONNX 11-13) | 2026-09-18 (paste "Sep 22": that is Ultra's date) | 2026-10-22 | 2026-09-30 on HF; blog dated **Oct 2** (paste right) |
| Params / arch | 456M, FastConformer enc + Transformer dec (not Parakeet) | 627M, Parakeet TDT v3 + 1 extra block | 149M ternary (1.58-bit) Parakeet v3 | NF params; Parakeet v3 base, low-bit `.fsq` | NF params; custom enc-dec (Needle blocks), 7 languages |
| Licence | Apache-2.0 (ships in Apache app: yes) | CC-BY-4.0, credit "Fluid Speech Pro by FluidVoice" (yes + attribution) | CC-BY-4.0 (yes + attribution) | weights CC-BY-4.0; CLI Apache-2.0 (weights yes + attribution) | Apache-2.0 (yes) |
| Leaderboard 9-set WER / RTFx (H200) | **5.77** / 20,472 (rank 6 open) | **6.06** / 3,690 (rank 11 open) | **not listed** (NF) | **7.05** / 2,111 (rank 28 open); own 4.82 on 7 sets | **not listed** (NF) |
| Other vendor WER | 5.22 on 7 public sets | 6.06 (card still says "#2 open": stale, see below) | 6.26 -> 6.55 on 7 sets vs v3; noisy 9.04 vs 6.72 | 4.82 (7 sets) | chart only: ahead of Whisper base on LibriSpeech, SPGISpeech, Earnings-22; numbers NF |
| Speed claim | 8,120 RTFx vLLM H100; CPU NF | CPU/browser NF | **113x real time, 8 x86 cores, Photon runtime only** (card) | NF numbers; "runs on CPU, no GPU" (card) | first token 11 ms, 1,319 tok/s on M4 Pro CPU (blog) |
| Streaming | **No** native streaming (card, limitation); offline chunks | NF (TDT offline; NeMo cache-aware not claimed) | NF | NF | NF (30 s windows) |
| Punctuation / casing | Card never says so (grep of card: none); sherpa issue #4492 mentions `use_punct` flags. **NF on card** | Yes (card) | Yes (v3 conventions, card) | Yes (inherits v3 conventions, card) | NF |
| Extras | verbatim vs **clean** mode (drops fillers/repeats), word timestamps, forced alignment, language ID (all card V) | clean mode (NeMo, ONNX, MLX; not GGUF), word timestamps NeMo only | word/segment timestamps, VAD head | word timestamps via `--json` | word timestamps, keyword boost (blog V), embeddings |
| Size | safetensors 912 MB; sherpa int8 archive 516 MB; community q4 ONNX ~285 MB (rjwittams, one-person re-export) | ONNX int8: enc 746 + dec 54 + joiner 7 = ~807 MB; fp32 enc 2.6 GB; no fp16 file | 178 MB safetensors (Photon only); sherpa int8 archive 328 MB | 157.6 MB `.fsq` (+163.7 MB `.bps.tar.zst`) | 16.9 MB `.cact`; 221 MB safetensors |
| Official runtime | transformers; community GGUF/ONNX | NeMo, transformers, onnx-asr, sherpa-onnx (card), GGUF parakeet.cpp | Photon (`pip install moondream`) | `pip install fermion-research` (CPU engine) | `pip install cactus-compute` C++ engine |
| **sherpa-onnx (CPU sidecar)** | **Yes, official archive** `sherpa-onnx-cohere-transcribe-2.0-nano(-int8)` in `asr-models` (V, 2026-12-12), but release v2.0.4 (12-09) is the latest and predates it (V; per `model-wiring-plan.md` the runtime merged after 2.0.4, not re-checked by me). Open issues #4492, #4493, #4520 (language=auto rejected, punct/ITN flags ignored, no native timestamps) | **Plausible**: card says ONNX works with sherpa-onnx (`nemo_transducer`); HF tag `sherpa-onnx` on `-onnx` repo. No official sherpa archive in `asr-models` (V) | **Yes, official archive** `...-redux-int8` 328 MB (V, 2026-11-12); plan reports sherpa int8 WER 13.86 vs 7.62 fp32 (plan, PR 4168; not re-fetched) | **No** (no archive; community `patimweb/phonon-2.5` tagged sherpa, unverified) | **No** (not in sherpa) |
| **parakeet.js / ORT-web WebGPU** | Not parakeet.js. Community `rjwittams/...-onnx-q4` tagged `webgpu`, needs Earshot's custom WGSL decoder (plan; Earshot not re-fetched). In-browser speed vs v2: NF | Same ONNX file names as parakeet.js repos (plan), so `fromUrls` is plausible; **no fp16**, int8 cannot run on WebGPU (app worker comment), fp32 2.6 GB. Needs a probe | No (safetensors/Photon) | Community `mrfakename/phonon-2.5-english-webgpu-weights`, `enriqueag/phonon-2.5-onnx` tagged webgpu; runtime NF | Community `mrfakename/whistle-ONNX` tagged webgpu; blog says demo "runs in this tab"; backend NF |

### Where the paste is right / where verified sources disagree
- **Right:** Cohere Nano Apache-2.0, ~285-290 MB q4, clean/verbatim modes, forced alignment, word timestamps; Redux 178 MB; Phonon 157.6 MB; Whistle 16.9 MB, Apache-2.0, Oct 2 (blog); Fluid on Parakeet v3 + Ultra with an added block.
- **Wrong or stale:** Nano "Dec 7" (base 12-04, ONNX 12-08); Redux "Sep 22" (12-04 no: HF 09-18); "Redux CPU efficiency" holds only on Moondream's Photon runtime (113x claim), not in sherpa where int8 loses accuracy (plan) and the file is 328 MB; "Native CPU: Yes" for Nano needs a sherpa newer than the latest release; "WebGPU Yes*" for Fluid/Redux/Phonon/Whistle rests on community repos and is unproven for this app's loaders.
- **Fluid card is stale:** it says "#2 open model, best under 1B". Today (12-12 board) Fluid is #11 at 6.06 and **Cohere Nano 5.77 and TheWhisper-turbo 5.65 beat it**. The board's 6.06 does match the card.
- **Phonon:** 4.82 is a 7-set number; the 9-set leaderboard score is 7.05 (worse than Parakeet v2 6.93). The paste's "Accuracy-to-size" holds, "best accuracy" does not.
- **Redux, Whistle:** not on the leaderboard at all (V: 54 open rows read). No independent English WER.

## 2. Control rows (current app models)
| Model | Class | Licence | Leaderboard WER / RTFx | Size | Note |
|---|---|---|---|---|---|
| nvidia/parakeet-tdt-0.6b-v2 (GPU control) | WebGPU, also sherpa | CC-BY-4.0 V | 6.93 / 6,148 (rank 23 open) | sherpa int8 482 MB | what parakeet.js 1.4.4 loads today |
| parakeet_tdt_transducer 110m (CPU control, bundled) | CPU | NF here | **NF** (not on board) | sherpa int8 108 MB V | app runs its CTC head |

## 3. Also newer or stronger than the five (leaderboard 12-12-2026, open weights, V)
Ranked by 9-set WER. "Ship?" = licence can go in an Apache-2.0 app. Created = HF `createdAt`.

| # | Model | WER / RTFx(H200) | Params | Licence | Created | Ship? | CPU runtime today | Browser runtime |
|---|---|---|---|---|---|---|---|---|
| 1 | CohereLabs/cohere-transcribe-2.0 | **4.97** / 8,718 | 2.15B | Apache-2.0 | 12-04 | yes | GGUF (CrispASR, transcribe.cpp per card); no sherpa archive (NF) | community ONNX only |
| 2 | oruk/oruk-fourier-2b | 5.52 / 254 | 2.04B | **CC-BY-NC** | 11-20 | **no** | sherpa tag | NF |
| 3 | SperoAI/odesa-1-mini | 5.53 / 929 | 2.04B | Apache-2.0 | 11-29 | yes | NF (141 downloads, unproven) | NF |
| 4 | TheStageAI/thewhisper-large-v3-turbo | 5.65 / 1,211 | 809M | CC-BY-4.0 | 2025-10-27, updated 12-11 | yes + attribution | ONNX tag; sherpa NF | Whisper-style, transformers.js plausible (NF for this repo) |
| 6 | Cohere Nano (see section 1) | 5.77 / 20,472 | 456M | Apache-2.0 | 12-04 | yes | sherpa (post-2.0.4) | community |
| 8 | salesforce SOV-Transcribe-1 | 5.96 / 601 | 26.6B | Apache-2.0 | 11-10 | yes, but far too big | no | no |
| 12 | nvidia Nemotron-3.5-Transcribe-30B-A4B | 6.13 / 473 | 33.7B | OpenMDW-1.1 | 10-07 | n/a, too big | no | no |
| 14 | Qwen/Qwen3-ASR-1.7B-hf | 6.15 / 836 | 2.04B | Apache-2.0 | 06-26 | yes | sherpa archive 0.6B int8 879 MB (V, 2026-04-07); 1.7B community | community `...-ONNX-WebGPU` |
| 15 | moondream/parakeet-ultra | 6.56 / 1,198 | 627M | CC-BY-4.0 | 09-22 | yes + attr | **official sherpa int8 487 MB (V)** | not in parakeet.js 1.4.4; community ONNX |
| 16 | Banafo Kroko-ASR-XL-EN-Offline | 6.59 / 27,988 | NF | `kroko-community-model-license-2.1`, gated | 11-10 | **NF: terms not readable (gated)** | tagged sherpa-onnx | NF |
| 17 | Reson8/Rumble-2-Flash | 6.60 / 6,338 | 509M | Apache-2.0 | 10-14 | yes | **official sherpa archive int8 560 MB (V, 12-04)**; supported by bundled 1.12.x: NF | NF |
| 18 | ibm-granite/granite-speech-5.0-2b | 6.68 / 548 | 2.31B | Apache-2.0 | 10-07 | yes | GGUF/audio.cpp | **official `-ONNX`, tags transformers.js + webgpu**, q4 ~1.7 GB (V) |
| 25/33 | granite-speech-5.0-470m-turboctc | 7.41 / 21,435 (NC variant 6.98 is CC-BY-NC: no) | 473M | Apache-2.0 | 08-04 (updated 11-25) | yes | CTC, native punct+caps, 7 langs; GGUF; no sherpa archive (NF) | community ONNX incl. `...-webgpu`; official: NF |
| 23/27 | parakeet-tdt-0.6b-v2 / v3 | 6.93 / 7.04 | ~600M | CC-BY-4.0 | 2025 | yes + attr | sherpa int8 482/488 MB | parakeet.js |
| 32 | SpeedAudio261119/SpeedASR-v1-65M | 7.38 / 203 | 65M | Apache-2.0 | 11-19 | yes | ONNX tag; 0 downloads, unproven | NF |
| 36 | nvidia/nemotron-speech-streaming-en-0.6b | 7.47 / 1,116 | 618M | NVIDIA open model licence (terms not read) | 2025-12-17 | check | sherpa streaming archives 80-1120 ms int8 464 MB (V); **streaming: yes** | NF |
| 47 | mistralai/Voxtral-Mini-4B-Realtime-2602 | 9.72 / 103 | 4.4B | Apache-2.0 | 2026-01-21 | yes, too big | no | no |
| 46 | microsoft VibeVoice-ASR-HF | 9.54 / 218 | NF | NF | NF | NF | no | no |
| 45 | Meta omniasr-llm-7b-v2 | 9.51 / 145 | 7B | NF | NF | NF | sherpa has OmniASR CTC 300M/1B archives (V, 2026-02-05) | no |

Not on the board (NF for WER): Moonshine (`moonshine-ai/moonshine-streaming-{tiny,small,medium}`, MIT, 2026-01-06, small 140M / medium 266M params V; sherpa has Moonshine v1 tiny/base archives, 30-111 MB, 2026-02-27 V; streaming variant in sherpa NF; Moonshine Voice repo v0.1.6 2026-11-06 V). Kyutai: only `stt-1b-en_fr` and `stt-2.6b-en` from June 2025 (V listing); nothing newer. Distil-Whisper: not on board (NF). Whisper large-v3 8.24, large-v3-turbo 8.75 (V): clearly behind.
Known defect: sherpa issues #4509/#4510 (open/closed 12-13): **Parakeet v3 INT8 drops speech that FP32 recognises**; the v3-int8 archive was re-uploaded 12-14. Re-test any int8 Parakeet archive before trusting it.

## 4. Released since June 2026 (HF createdAt, V)
Qwen3-ASR -hf 06-26 | Granite 5.0 470m 08-04 | Redux 09-18 | Ultra 09-22 | Whistle 09-30/10-02 | Granite 5.0 2B 10-07 | Nemotron 3.5 Transcribe 10-07 | Rumble-2-Flash 10-14 | Phonon 2.5 10-22 | Fluid Speech Pro 10-30 | Kroko XL 11-10 | SOV-Transcribe-1 11-10 | SpeedASR 11-19 | Oruk-fourier 11-20 | GigaAM-Multilingual-v2 (MIT, 7.44) 11-26 | Odesa-1-mini 11-29 | **Cohere Transcribe 2.0 + Nano 12-04** | `nemotron-3.5-asr-streaming-0.6b` 05-15 (just before; 11.09 on board, streaming mode).

## 5. Runtime facts (V)
- **sherpa-onnx**: latest release **v2.0.4 (2026-12-09)**; v2.0.3 11-22, v2.0.2 11-19. Release notes list fixes (NeMo TDT beam search, NeMo streaming) and no new ASR model; models ship via the rolling `asr-models` release (570 assets, last update 12-14). App bundles ~1.12.x (plan: Read, exact version NF); minimum sherpa version per archive: NF. So **v2.0.x is a big jump** from 1.12; every archive below needs a probe.
- **parakeet.js**: npm latest 1.4.4 (2026-04-01); repo (MIT) last push 2026-10-24, git history shows a "bump to 1.4.8" (05-25) that is **not on npm**. Model list on `main` NF (could not fetch `src/models.js`); plan (Read, 1.4.4) says only v2/v3 keys; `fromUrls` accepts arbitrary files of the same shape.
- **onnxruntime-web**: latest 1.31.1 (2026-10-26). App is on 1.24.1 via parakeet.js (plan). **@huggingface/transformers**: 4.3.2 (2026-10-28); 4.3.0 notes mention Granite Speech and Moonshine fixes; no Parakeet/Cohere architecture mentioned in the notes read (NF).
- **whisper.cpp**: latest v1.9.6 (2026-11-23); Parakeet/Cohere/Granite support in it: NF. Cohere's card lists community C++/GGUF runtimes (CrispASR, transcribe.cpp, audio.cpp), none vetted here.

## 6. What changed versus `model-wiring-plan.md`
- Plan has no leaderboard data. Now: **Cohere Transcribe 2.0 (2B, Apache-2.0) is #1 open at 4.97** (new 12-04), Nano is #6.
- Plan's "nothing newer from NVIDIA" covers Parakeet only; **Nemotron 3.5 Transcribe 30B** (10-07) and `nemotron-3.5-asr-streaming-0.6b` exist (too big / streaming).
- Plan missed: Granite 5.0 470m turboctc and the official Granite 2B `-ONNX` for transformers.js+WebGPU; Rumble-2-Flash with an official sherpa archive; TheWhisper-turbo; Qwen3-ASR sherpa archive; Odesa; Kroko; SpeedASR; sherpa defect #4509.
- Plan said Whistle date "not exact": the Cactus blog says October 2 (paste right). Plan agrees with this file on Fluid, Nano, Redux and Phonon facts (spot-checked: sizes, licences, dates, sherpa archives).
- Fluid's accuracy ranking in its own card is out of date (see section 1).

## 7. Recommendation (top 2 per class; nothing below has been run)
**CPU (sherpa sidecar)**
1. **Cohere Transcribe 2 Nano.** Best verified accuracy for its size (5.77, Apache-2.0, clean mode, 14 languages). Cheapest path: official int8 archive (516 MB) + a sherpa build newer than v2.0.4 (master or next tag); add a `sherpa-cohere` args builder. Unverified: CPU speed, punctuation output, whether 1.12.x can load it (likely no), auto-language bug #4492/#4493.
2. **Fluid Speech Pro (int8 ONNX).** Same `nemo_transducer` loader the app already uses for Parakeet, 6.06 vs v2 6.93, CC-BY (credit string). Cheapest: download `-onnx` int8 files (~807 MB) and probe with the bundled exe `--model-type=nemo_transducer`. Unverified: whether the extra block loads in 1.12.x, int8 accuracy loss (see #4509 on v3 int8), CPU speed. Runner-up if loader risk matters: Rumble-2-Flash or Parakeet Ultra (official sherpa archives).

**WebGPU**
1. **Fluid Speech Pro via parakeet.js `fromUrls`** (same file names as the v2 repos). Blocker: no fp16 export; int8 is not WebGPU-usable in this app; fp32 is 2.6 GB. Probe on the 3090 box, convert to fp16 ourselves if it loads. Unverified: loads at all, VRAM, speed.
2. **Cohere Transcribe 2 Nano** via the community q4 ONNX + Earshot decoder (new loader, separate project; q4 ~285 MB) or, officially supported alternative, **Granite Speech 5.0 2B `-ONNX` in transformers.js 4.3.2** (WebGPU tagged, Apache-2.0, 6.68, but ~1.7 GB q4 and a new runtime). Unverified for both: in-app speed vs v2, memory, quality of the community conversion.

Not verified at all: any model's speed on the target laptop CPUs or the Windows boxes; Kroko licence; Redux/Whistle independent WER; Moonshine WER; whether the bundled sherpa 1.12.x loads any archive above.
