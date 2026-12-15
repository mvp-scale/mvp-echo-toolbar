# Model wiring plan: pluggable CPU and WebGPU models

Written 2026-12-15. Marks: **Read** = read from code (file:line). **Verified** = fetched from the URL shown on 2026-12-15 (HF API `huggingface.co/api/models/<id>`, GitHub API, model cards). **Not found** = could not confirm; not repeated as fact. Nothing was run on Windows. No app code was changed.

Bottom line: the app has no model registry; both engines are hard-wired to one model each. All five pasted candidates exist, but only two can reach this app's CPU path today (Redux and Cohere Nano via sherpa-onnx), and neither WebGPU claim in the paste is backed by a loader we have. The cheapest, highest-value first step is a zero-code probe of existing sherpa-onnx archives (Part 3, phase 1).

---

## Part 1. How models load today

### GPU path (renderer worker, parakeet.js)

| Seam | Where | Hard-coded to v2? |
|---|---|---|
| Model id shown to engine port | `app/stt/webgpu-model-manager.js:12` `webgpu-parakeet-0.6b`, label `:13`; adapter rejects any other id `app/stt/adapters/webgpu-bridge-adapter.js:215` | Yes, one id |
| Download manifest | `app/main/model-store.js:44-71` keyed by variant `fp16`/`fp32`/`int8` (names + exact byte counts, no hashes) | Yes: variants are one model's encoders |
| Download base URL | `model-store.js:32-34` release tag `models-parakeet-tdt-0.6b-v2` (env `MVP_MODEL_BASE` overrides) | Yes |
| On-disk location | `model-store.js:78-82` `%LOCALAPPDATA%\mvp-echo-toolbar\models`, flat directory | Flat, shared |
| Complete check | `model-store.js:85` size equality only | Size only |
| Download | `ensureModel` `:183` single-flight per variant; `.part` then rename after size check (`model-downloader.js:319-371`); parts for >2 GB (`:380-490`) | Generic |
| Prune | `pruneOtherVariants :105` deletes every other variant's files by name; `pruneAfterLoad :128` only after a successful load and when nothing is downloading | Cross-variant, by filename |
| Serving to renderer | `app/main/model-server.js:141` every request reduced to `basename()`, so **nested directories cannot be served** | Flat names only |
| IPC | `main-simple.js:870` `model:ensure(variant, modelId)`; `:927` `webgpu:model-loaded` triggers prune; `:947` prefetch hard-codes `fp16`; renderer call `CaptureApp.tsx:217` | `modelId` is used only for progress |
| Worker load | `app/renderer/app/webgpu/inference-worker.ts:141` `getParakeetModel('parakeet-tdt-0.6b-v2', ...)` (hub fallback), `:71` log text, `:148` `ParakeetModelClass.fromUrls` (disk path) | Hub fallback hard-coded; `fromUrls` is parakeet-specific |
| fp16 vs fp32 | chosen per machine from `adapter.features.has('shader-f16')` (BRIDGE.md:171 and worker comment `:103`); decoder pinned int8 on WASM `:110` | Parakeet encoder/decoder_joint split |
| Legacy IndexedDB keys | `app/renderer/app/webgpu/model-cache.ts:26-29` `model:parakeet-tdt-0.6b-v2[:fp16]:1`; superseded suffixes `:59-63` | Hub path only; the disk store bypasses it |
| parakeet.js | `node_modules/parakeet.js` 1.4.4; `src/models.js` lists only `parakeet-tdt-0.6b-v2` and `-v3` (repos `ysdede/parakeet-tdt-0.6b-v{2,3}-onnx`); `fromUrls` takes arbitrary URLs (README); depends on `onnxruntime-web` 1.24.1 | Library accepts any URL set with the same encoder / decoder_joint / vocab shape |

### CPU path (sherpa-onnx sidecar)

| Seam | Where | Hard-coded? |
|---|---|---|
| Model id / label / dir | `app/stt/local-model-manager.js:12-14` `local-fast`, `English CPU`, dir `sherpa-onnx-nemo-parakeet-tdt_ctc-110m-en-int8`; `listModels :83` returns one entry | Yes, one model |
| Where files come from | `:28-56` `process.resourcesPath` then project tree; needs `model.int8.onnx` + `tokens.txt`. Bundled by `package.json:75-84` `extraResources` (110m only) | Bundled only, no download path |
| Command line | `local-sidecar-adapter.js:108-118` `--nemo-ctc-model=<dir>/model.int8.onnx --tokens=... --num-threads=4`. The 110m hybrid model is therefore run through its **CTC head**, not as a transducer | Yes: flag and file name |
| Output | `:194-212` first JSON line with a `text` field from stdout+stderr | Generic |
| Binary | `local-model-manager.js:15`, `sherpa-onnx-bin/MVP-Echo CPU Engine (sherpa-onnx).exe` + `sherpa-onnx-c-api.dll` (Read: string in the DLL mentions 1.12.15; exact version Not found) | Pinned by the bundle |
| Config persistence | `local-sidecar-adapter.js:63-93` `{activeModelId}` file; adopts the bundled model when none is chosen | Single id |

### Remote adapter and selection

| Item | Where |
|---|---|
| Remote ids `gpu-english`, `parakeet-tdt-0.6b-v2-int8` (default), `-v3-int8` are **server-side ids**, listed by `GET /v1/models`, switched by `POST /v1/models/switch` (`remote-adapter.js:7-9, 62, 347`). The app does not host them; nothing to wire. |
| Routing: the id prefix **is** the routing table: `webgpu-` to GPU, `local-` to CPU, everything else remote (`app/stt/engine-state.js:44-48`). New models must keep these prefixes. |
| Default `local-fast` (`engine-state.js:36`; `engine-manager.js:66`). Switch and restore at `engine-manager.js:667`, `:155-179`. `_needsWavConversion` is true for the sherpa adapter (`:342`). |
| UI: `SettingsPanel.tsx:30-37` hard-coded display tables (`WEBGPU_MODEL_META` has one entry), `:41-47` `LOCAL_MODELS` one entry, quality/speed strings such as "98%" and "<400ms" are literals with no measurement in code, group filters `:214,243,261,278`, switch handling `:489-540`. |

### Where a new model plugs in (the seams)

1. A registry replacing the three one-entry managers (`webgpu-model-manager.js`, `local-model-manager.js`, `WEBGPU_MODEL_META`/`LOCAL_MODELS`).
2. `MANIFEST`/`DEFAULT_BASE`/prune in `model-store.js` (needs per-model scope and unique flat file names because the server flattens paths).
3. A per-loader arguments builder in `local-sidecar-adapter.js:113` (CTC vs transducer vs Cohere flags).
4. A per-loader branch in `inference-worker.ts:141-163` (parakeet.js vs anything else).
5. The adapter id guard `webgpu-bridge-adapter.js:215`.

---

## Part 2. The pasted candidates, checked

Paste source: `_review/full-scan/2026-model-candidates.md` (renamed from `model-candidates.md`) (author unknown). Dates below are HF repo creation dates from the API unless stated; the card text gives no release date for most.

| Fact | Cohere Transcribe 2 Nano | Fluid Speech Pro | Parakeet Redux | Phonon 2.5 English | Cactus Whistle |
|---|---|---|---|---|---|
| Exists | Verified (HF ONNX repo `rjwittams/cohere-transcribe-2-nano-onnx-q4`; base `CohereLabs/cohere-transcribe-2.0-nano`) | Verified (`FluidVoice-Labs/fluid-speech-pro`, `-onnx`) | Verified (`moondream/parakeet-redux`) | Verified (`FermionResearch/Phonon-2.5-English`) | Verified (`Cactus-Compute/whistle`) |
| Publisher | Cohere / Cohere Labs (base, Verified); ONNX q4 conversion by individual `rjwittams` | FluidVoice-Labs ("team behind FluidVoice") | moondream | FermionResearch | Cactus Compute, Inc. |
| Date | base 2026-12-04, ONNX 2026-12-08 (paste says Dec 7: close, not exact) | base 2026-10-30, ONNX 2026-11-13 (paste "Nov": ok) | repo 2026-09-18, last edit 09-23 (paste "Sep 22": **not confirmed**) | 2026-10-22 (paste "Oct": ok) | 2026-09-30 (paste "Oct 2": not exact) |
| Licence | Apache-2.0 (base and ONNX card) | CC-BY-4.0, wants credit "Fluid Speech Pro by FluidVoice" | CC-BY-4.0 | Weights CC-BY-4.0; its CLI/repo Apache-2.0 | Apache-2.0 |
| Redistribute in an Apache-2.0 app? | Yes (Apache-2.0) | Yes with attribution (as v2 today) | Yes with attribution | Weights yes with attribution; **runtime source: Not found** | Yes (Apache-2.0) |
| Base / architecture | New Conformer enc-dec, ~450M params, 14 languages | Parakeet TDT 0.6B v3 and Moondream Parakeet Ultra fine-tune, 0.63B, +1 block; 25 European languages | 1.58-bit (ternary) parakeet-tdt-0.6b-v3, 25 languages | Based on parakeet-tdt-0.6b-v3, English only | Architecture **Not found**; 7 languages (which: Not found) |
| Files / size | ONNX q4: fp16 encoder `.data` 213 MB + `decoder.bin` 58 MB + `align.onnx.data` 14 MB = ~285 MB (card: "about 286 MB"; paste "~290 MB": ok) | ONNX int8 encoder `.data` 746 MB + decoder 54 MB + joiner 6.6 MB (card "801 MB"); fp32 encoder `.data` 2.59 GB (card "2.67 GB"); paste gave only "630M params" | `model.safetensors` 177.8 MB (paste "178 MB": ok). **Not ONNX.** | `phonon-2.5-en.fsq` 157.6 MB (paste: ok). Format Not found (not ONNX, not safetensors) | `whistle.cact` 16.9 MB (ok); also `whistle.safetensors` 221 MB |
| Runtime named by publisher | Own WGSL decoder + ORT encoder in Earshot (Apache-2.0, `rjwittams/earshot`); card: graphs need ORT contrib ops (MatMulNBits) | onnx-asr (Python), sherpa-onnx (Python) | Photon, `pip install moondream>=2.4.0` | `fermion-research` pip package, CPU engine on Windows/Linux, MLX on Apple | `cactus-compute` Python package |
| onnxruntime-web WebGPU as this app uses it | **Partly**: encoder ONNX targets WebGPU+`shader-f16`, but the working browser path is Earshot's custom decoder, not parakeet.js. New loader needed. In-browser speed vs v2: Not found (only "14x faster than WASM on an M4") | **Not found.** Same file names as ysdede's parakeet.js repos (`encoder-model*.onnx`, `decoder_joint-model*.onnx`, `vocab.txt`), so `fromUrls` is plausible, but no fp16 file is published and WebGPU cannot run int8 (worker comment `inference-worker.ts:95-101`); fp32 = 2.6 GB. Needs a probe | **No** (safetensors/Photon). A community Space exists by name only | **Not found** (a Space named `phonon-2.5-english-webgpu` exists; its runtime is not stated on the page) | **Not found** (a Space named `whistle-webgpu` exists; card does not say the backend) |
| sherpa-onnx CPU | **Yes, but unreleased**: official `sherpa-onnx-cohere-transcribe-2.0-nano-int8.tar.bz2` 515.9 MB in the `asr-models` release (2026-12-12); runtime merged in PR 4481 on 2026-12-12, which is 16 commits **after** tag v2.0.4 (2026-12-09, the latest release). Open issues: auto-language, punct/ITN flags ignored (#4492), native timestamps (#4520) | **Yes**: card says `from_transducer(model_type="nemo_transducer")` and ships sherpa-layout `.int8` files + `.clean` graphs. No official sherpa archive found. Clean mode on sherpa: card only | **Yes, official archive**, int8 327.7 MB (`sherpa-onnx-nemo-parakeet-tdt-0.6b-redux-int8`, 2026-11-12; unpacked ~670 MB). **But** sherpa PR 4168: English WER 7.62% fp32 vs **13.86% int8**; dense weights, so no runtime saving | **No** | **No** (no sherpa model listing) |
| Features from the cards | Verbatim and clean (filler/repetition removal) modes, word timestamps, forced alignment, language detect (Verified, card). Punctuation: **not listed on the card** (paste says yes) | Clean mode (fillers, repeats) off by default; punctuation and case; timestamps NeMo version only | Segment/word timestamps; built-in VAD head | Word timestamps with `--json`; OpenAI-compatible server | Word timestamps, embeddings |
| English accuracy (publisher's own, different test sets, **not comparable with each other**) | 5.77 avg WER over 9 Open ASR English sets | 6.06 vs v3 7.04 vs v2 6.93 (their table, 7 public + 2 private sets) | 6.55 vs v3 6.26 (7 Open ASR sets; worse on noisy 9.04 vs 6.72) | 4.82 avg over 7 sets (LS clean 1.64, AMI 8.76) | Not found |

Sources: HF API and cards for each id above; `huggingface.co/CohereLabs/cohere-transcribe-2.0-nano`; `robert.wittams.com/posts/earshot/`; `github.com/rjwittams/earshot` (Apache-2.0 per GitHub API); `github.com/k2-fsa/sherpa-onnx/pull/4168`, `/pull/4481`, issues 4492/4520; asset list at `github.com/k2-fsa/sherpa-onnx/releases/tag/asr-models`; sherpa docs `k2-fsa.github.io/sherpa/onnx/pretrained_models/offline-transducer/nemo-transducer-models.html`.

Paste claims **not supported**: "Phonon/Redux/Whistle/Fluid WebGPU: Yes*" (no runtime shown), "Redux 178 MB for CPU efficiency" (178 MB is the Photon safetensors; the sherpa int8 file is 328 MB compressed and loses ~6 WER points), "Redux WASM CPU: Yes", Cohere Nano "Native CPU: Yes" (only on an unreleased sherpa build).

### The NVIDIA line and sherpa, now

| Item | Status |
|---|---|
| `parakeet-tdt-0.6b-v2` | Verified: HF created 2025-04-15, CC-BY-4.0, still the GPU engine's model |
| `parakeet-tdt-0.6b-v3` | Verified: 2025-08-04, CC-BY-4.0, 25 languages |
| Newest official NVIDIA Parakeet | Verified: `nvidia/parakeet-unified-en-0.6b`, 2026-04-07, licence `nvidia-open-model-license` (HF metadata). Nothing newer from the `nvidia` org in the search (list sorted by creation date, checked 2026-12-15). Matches FULL_SCAN_PLAN.md |
| Parakeet Ultra | Verified: `moondream/parakeet-ultra`, 2026-09-22, CC-BY-4.0, safetensors 1.26 GB; sherpa int8 archive 487 MB exists. English WER: Not found (only a 6-language multilingual average: Ultra 19.16, Redux 21.68, v3 22.38 per sherpa PR 4168) |
| parakeet.js | Verified (npm): latest 1.4.4, 2026-04-01; GitHub repo last pushed 2026-10-24, MIT. Supports `v2` and `v3` keys only (Read `src/models.js`). No release for Ultra/unified/Fluid |
| sherpa-onnx | Verified: latest tag v2.0.4 (2026-12-09). The app bundles a 1.12.x-era build (Read, above). Newer English CPU archives in the `asr-models` release: `parakeet-tdt-0.6b-v2-int8` 482 MB, `-v3-int8` 488 MB, `-ultra-int8` 487 MB, `parakeet-unified-en-0.6b-int8-non-streaming` 501 MB, `parakeet_tdt_transducer_110m-en-36000-int8` 108 MB (2026-05-03; transducer form of the bundled model family). Every transducer uses `--encoder --decoder --joiner --tokens --model-type=nemo_transducer`. Minimum sherpa version for them: **Not found** (docs name one only for Haas-ja, >= 2.0.4) |
| Better English CPU model than the 110m? | Candidates exist (v2/Ultra/unified int8, about 4x larger). Whether any is faster than real time on the target CPUs and better on dictation audio: **not measured**; harness decides |

---

## Part 3. Design

### Registry (smallest safe change)

One CommonJS file, `app/stt/model-registry.js`, plain data plus a validator; no new dependency. The renderer receives its public fields through the existing `listModels` path.

| Field | Meaning |
|---|---|
| `id` | Keeps the prefix rule: `webgpu-*`, `local-*`. The existing `webgpu-parakeet-0.6b` and `local-fast` ids stay unchanged (saved selections keep working) |
| `engine`, `loader` | `webgpu`/`parakeet-js`, `local`/`sherpa-nemo-ctc` (today), `sherpa-transducer`, `sherpa-cohere`, later `webgpu`/`custom` |
| `label`, `languages`, `note` | Replaces the literal "98%" strings; no accuracy percentage until the harness produces one |
| `files` | Per variant: `{name, bytes, sha256, parts?}`; names **prefixed by model key** so they stay unique in the flat served directory |
| `baseUrl` | Release asset URL (own mirror, as today) |
| `licence` | `{spdx, attribution, redistribute:true}`; a test fails the build if a registry entry lacks one, and the NOTICE file is generated from it |
| `requires` | `{shaderF16, minVramMB, sherpaMin, minRamMB}` |
| `bundled` | true only for the shipped 110m |
| `status` | `candidate` (hidden unless a debug switch is on) / `optional` / `default` |

### Selection and download

- Selection reuses `engine-state.js` unchanged: the id prefix routes; `switchModel` validates the id against the registry instead of `MODEL_ID` equality (`webgpu-bridge-adapter.js:215`, `local-model-manager.js:72`). An unknown saved id falls back to the default rather than erroring (restore path `engine-state.js:201`).
- Download reuses `ensureModel`: generalise `MANIFEST[variant]` to `manifest[modelKey][variant]`, keep single-flight per `modelKey:variant`, `.part`-then-rename, parts and the silence-based deadline. **Add** sha256 verification after the size check, before rename (today only sizes are checked).
- CPU models become downloads into the same store (no `extraResources` growth); the 110m stays bundled as the guaranteed floor. Mirror individual files (not `.tar.bz2`) on our release so no extractor is needed.
- **Never-delete-on-failure rules, extended:** (1) a failed or partial download of model B never touches model A's files (the `.part` is the only thing removed); (2) pruning stays after-load only, and is scoped to variants of the same model, never across models; (3) removing an entire model is a separate explicit user action, never automatic; (4) the legacy IndexedDB prune (`model-cache.ts`) is not extended: new models use the disk store only; (5) the bundled 110m can never be pruned; (6) a model that fails to load falls back to the previous selection and keeps its bytes.
- `model-server.js` needs no change if file names are unique and flat.

### Evaluation harness and promotion

Per FULL_SCAN_PLAN.md "The harness" (`:205-210`): fixed set (48 seam-test sentences plus long natural dictations, hand-checked references), real pipeline (`--replay` for GPU, the sherpa binary for CPU), one CSV (WER normalised and raw, time to text, RTF, peak memory/VRAM, commit sha). **Decision rule, unchanged:** replace only if WER is better by more than the run-to-run spread **and** time to text is no worse on the slower machine. Additions for these candidates:

| Rule | Why |
|---|---|
| Same normaliser for every model (case, punctuation, numerals, "okay"/"ok", contractions) and report raw too | Output style differs between models; an unnormalised WER measures style |
| Reference is **verbatim**; filler/repeat modes are scored twice (verbatim and clean) | Clean mode deletes words the reference contains |
| Clean-mode gate: every deleted token must be in a fixed filler list or an immediate repeat; any other deletion is a failure | "No semantic changes" |
| 5 runs per file, spread from those | The plan says 20-30 min of audio cannot resolve 0.13 points; the report must say "no winner" inside the noise |
| Vendor WER tables are not inputs | Different sets and normalisers (the cards above disagree on v3's own English WER: 6.26 vs 7.04) |

### Phased plan

| Phase | What | Where | Needs Windows? |
|---|---|---|---|
| 1. Probe, zero code | Run the existing official sherpa archives (v2-int8, Ultra int8, unified int8, 110m transducer, Redux int8 as a control) with the **bundled** exe via `--encoder/--decoder/--joiner --model-type=nemo_transducer` on the seam recordings; record wall time and text vs the 110m. Also record whether the bundled 1.12.x loads them | Windows XPS + 3090 box (the Linux dev box has no matching binary; a Linux sherpa build can check text only) | Yes (timing); Linux for text sanity |
| 2. Registry and store | `model-registry.js`, per-model manifest, unique names, sha256, prune scope, licence check, `SettingsPanel` from registry; unit tests in the style of `test/d-download.test.js` (injected sizes, no gigabytes) | Linux, `npm run gate` | No |
| 3. CPU loader builder | `sherpa-transducer` args in `local-sidecar-adapter.js`; fake-binary tests for argument shape and output parsing; upgrade the bundled binary to 2.0.4 if phase 1 shows the old one cannot load | Linux for tests; Windows to verify the new exe | Final check yes |
| 4. Harness | `scripts/eval-models.*`: runs files x models, CSV, normaliser, clean-mode diff gate; self-test on public WAVs with known WER | Linux for the CPU half; GPU half needs real WebGPU (`--replay`) | GPU half yes |
| 5. GPU probes | (a) Fluid Speech Pro fp32 via `fromUrls` on the 3090 Ti (fixed names, 2.6 GB); if it loads and is better, convert to fp16 ourselves (CC-BY permits) and re-probe; (b) 1650: VRAM and shader-f16 behaviour. Cohere Nano on WebGPU needs a new loader port from Earshot: separate project, only after the CPU results | Windows both machines | Yes |
| 6. Promote | Candidate to `optional` only if the rule passes on both machines; default never changes in the same release as the wiring | Release process in CLAUDE.md | Yes |

### Risks

| Risk | Detail / handling |
|---|---|
| Licences | CC-BY-4.0 (Fluid, Redux, Phonon, Ultra, v2/v3) needs attribution shown and the licence text shipped; Fluid asks a specific credit string. Unified is **NVIDIA Open Model License**, not CC-BY: read before redistributing. Phonon's runtime source is Not found, so it is unusable even if the weights are free. Apache-2.0 Cohere/Whistle are cleanest |
| Supply chain | Cohere Nano ONNX is a one-person re-export; the official sherpa export is the safer source. Mirror to our release and pin sha256; never fetch from HF at run time |
| Unreleased runtime | Cohere Nano needs a sherpa build after v2.0.4 (not a tagged release) plus known issues (#4492 punct/ITN flags ignored, language must be given, #4520 timestamps). The bundled 1.12.x is untested on any of these archives |
| Output normalisation | Models differ in casing, punctuation, numerals; the app pastes the text raw, so a "better WER" model can read worse. Score raw and normalised; review samples by eye |
| Punctuation | Cohere card does not list punctuation; Redux/v3-line models do emit it. Check on real output |
| Filler and repeat removal | Changes words by design; the user may paste the wrong text. Off by default if ever shipped, verbatim is the test baseline, and the deletion gate above applies |
| Int8 accuracy loss | Redux int8 is 13.86 vs 7.62 fp32 on English (sherpa PR 4168): do not assume a published WER survives quantisation. Harness the exact file we ship |
| Memory / VRAM (GTX 1650, 4 GB) | v2 fp32 is 2.36 GB (58% of 4096 MB, BRIDGE.md:171), fp16 1.18 GB. Fluid Pro fp32 is 2.6 GB with no published fp16, so it is likely tight; Cohere Nano (~285 MB files) is small but its VRAM use is **Not found**. WebGPU cannot measure free VRAM (BRIDGE.md:191), so `requires.minVramMB` is advisory and the load must keep its timeout/fallback |
| Disk | Each added model is 0.1 to 2.6 GB in LOCALAPPDATA; no automatic cleanup across models by design; show size before download |
| CPU time | A 0.6B int8 model is about 4x the bundled one; the CPU engine is the bottom rung of the fallback ladder, so a slow candidate must never replace the 110m as the default without the time-to-text check on the XPS |
| Scope creep | One model at a time through the harness; one pattern per release (FULL_SCAN_PLAN rule 5) |

---

## Recommendation: one model per engine, ranked

"Best" here means best supported by the facts verified above plus cheapest to integrate in this architecture. No candidate has been measured in this app; the harness still decides promotion. Order within each engine is by that standard, not by a WER claim.

### CPU engine (sherpa-onnx sidecar)

| Rank | Model | Why (verified facts only) | Cheapest integration path |
|---|---|---|---|
| **1** | `parakeet-tdt-0.6b-v2` int8 (official sherpa archive, 482 MB) | Listed in sherpa's own transducer docs with exact flags; CC-BY-4.0, no special credit string; the same model as the GPU engine, so text style matches across engines; accuracy 6.05 vs the bundled 110m's 7.49 (FULL_SCAN_PLAN.md, publisher figures) | Registry row plus a `sherpa-transducer` args builder (`--encoder/--decoder/--joiner --tokens --model-type=nemo_transducer`, `local-sidecar-adapter.js:113`); download via the existing store; 110m stays bundled. Zero new runtime if phase 1 shows the bundled 1.12.x loads it; otherwise swap the exe for v2.0.4 (released) |
| 2 | Fluid Speech Pro int8, sherpa layout (801 MB per card) | Best vendor-reported English WER among the transducers (6.06 vs v2 6.93 in its own table, single source); CC-BY-4.0 with a named credit; `.clean` graphs give filler/repeat removal by swapping files. Weaknesses: no official sherpa archive (only the card's word), 25-language base, 1.6x v2's encoder size | Same loader and flags as rank 1; only the registry row and a clean/verbatim switch differ. Do it after rank 1 proves the loader |
| (3) | Parakeet Ultra int8 (official archive, 487 MB) | Same code path as rank 1 at no extra cost; English WER **Not found** | Registry row only |

Rejected for CPU now: **Redux int8** (13.86 vs 7.62 WER, sherpa PR 4168; no runtime saving). **Cohere Nano** (runtime is not in any tagged sherpa release; open issues on punctuation flags and language; 14 languages). **Phonon, Whistle** (not ONNX, no sherpa support, runtime source or accuracy Not found).

What would change the answer: (a) phase 1 shows a 0.6B int8 model is not fast enough on the XPS, then keep the 110m and test only the 108 MB transducer export; (b) sherpa tags a release with PR 4481 and the harness shows Cohere Nano ahead, then it becomes rank 1 for its Apache-2.0 licence and 516 MB archive; (c) the unified model's licence is read and acceptable and it wins the harness; (d) the harness shows rank 1 is within the noise of the 110m, then no change ships.

### WebGPU engine (parakeet.js in the renderer worker)

| Rank | Model | Why (verified facts only) | Cheapest integration path |
|---|---|---|---|
| **Keep** | `parakeet-tdt-0.6b-v2` (control) | Nothing verified here beats it on a loader we have; FULL_SCAN_PLAN.md verdict stands | none |
| **1 (candidate)** | Fluid Speech Pro, fp32 first | The only candidate whose published ONNX file names match parakeet.js's layout (`encoder-model.onnx`, `decoder_joint-model.int8.onnx`, `vocab.txt`), so `fromUrls` needs no new loader. Same model also serves the CPU engine (rank 2 above), so one download story. Open: no fp16 published and fp32 is 2.6 GB (2.36 GB v2 fp32 already takes 58% of the 1650); whether parakeet.js accepts the extra encoder block is **Not found** | Registry row with unique file names, then a probe on the 3090 Ti; if it loads and wins, convert to fp16 ourselves (CC-BY allows it), publish with sha256, probe the 1650 |
| 2 | Cohere Transcribe 2 Nano (q4) | The only candidate with a working published WebGPU path (Earshot, Apache-2.0, fp16 encoder plus hand-written WGSL decoder), small (~285 MB), Apache-2.0 weights, native verbatim/clean modes | Not cheap: a second loader (`custom`) ported from Earshot: mel, tokenizer, prompt, WGSL decoder, own warmup and device-loss handling. Do only after the CPU results |

Rejected for WebGPU now: Redux (Photon-only), Phonon and Whistle (no browser runtime shown), Ultra and unified (no parakeet.js support; ONNX int8 cannot run on WebGPU).

What would change the answer: (a) Fluid fp32 does not load in parakeet.js or does not fit the 1650 and we will not ship a converted fp16, then Cohere Nano moves to rank 1; (b) parakeet.js ships Ultra or unified support, which would make those a registry-only trial; (c) the harness shows no candidate beats v2 by more than the spread, then the GPU engine stays unchanged and only the CPU engine moves.

### Recommended first step

Phase 1: a zero-code probe of the official sherpa archives (v2-int8 first, then Ultra and the 110m transducer) with the bundled exe on the XPS and the 3090 box. It answers, in under an hour, whether the bundled sherpa loads them, how slow they are, and whether CPU rank 1 is worth the registry work.
