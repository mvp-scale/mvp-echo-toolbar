# Model integration plan: configurable, sticky CPU / WebGPU / remote models

Written 2026-12-15 against d87463a. Planning only: no app code changed. Supersedes the candidate list in `model-wiring-plan.md` (its seams and facts still stand); folds in `model-landscape-2026-12.md` (present, read last).
Marks: **V** = Verified (I ran or fetched it today) · **R** = Read from code (file:line) · **D** = from a named project doc, not re-checked by me · **N** = Not found · **A** = Assumption.

**Bottom line.** The selection is already sticky (one record, no auto-switch). What is missing is an install layer: a registry row per model, an install record per model on disk, and a launch check that only stats files. Of the five requested models, **none is verified to run in this app**. Three have a plausible path on runtimes we already ship: Phonon (WebGPU via parakeet.js), Fluid Speech Pro (CPU via sherpa, plus WebGPU fp32 only), Redux (CPU via sherpa). Cohere Nano and Whistle need runtimes we do not have. All five go in the registry from the first package. Each gets an honest status: `ready`, `experimental` or `unavailable (reason)`.

---

## 1. Persistence: today vs target

### What is saved today
| Item | Where | Mark |
|---|---|---|
| Selection `{rev, engine, modelId, gpu, endpoint, userSelectSeq}`. Status, progress and failure are stripped before saving | `%APPDATA%\…\engine-state.json` (atomic write + backup) | R engine-state.js:67-98,211-218; engine-manager.js:233-269 |
| Legacy per-adapter ids, still written | `local-sidecar-config.json`, `webgpu-adapter-config.json` `{activeModelId}` | R local-sidecar-adapter.js:48,63-69; webgpu-bridge-adapter.js:93,110 |
| GPU model files (v2 fp16/fp32/int8). Flat directory, checked by size only. No hash, no install record | `%LOCALAPPDATA%\mvp-echo-toolbar\models\`. Falls back to userData (Roaming) when LOCALAPPDATA is unset | R model-store.js:44-95; main-simple.js:861 |
| Hub-path copy of v2 | IndexedDB `parakeet-cache-db/file-store`, localStorage `mvp-echo:cache-version` | R model-cache.ts:15-29,96-106 |
| "fp16 has loaded here" marker | localStorage `mvp-echo:fp16-loaded` | R fp16-verdict.ts:23 |
| CPU model: 110m CTC int8, bundled, never downloaded (`model.int8.onnx` 131,652,171 B) | installer resources | R local-model-manager.js:14,28-56; V (dev tree) |
| ORT wasm runtime | Fetched from the jsdelivr CDN by parakeet.js. The app never sets `wasmPaths` | R node_modules/parakeet.js/src/backend.js:54-61; V (grep of app/: no `wasmPaths`) |
| Startup prompts | Welcome window on first run only (`welcome-config.json`). No model prompt exists | R main-simple.js:805-806 |

### Every way a restart can re-download or touch the network today
1. A v2 file whose size is wrong is re-downloaded, by design (self-heal). R model-store.js:85-95; model-downloader.js:313-371.
2. Quitting mid-download deletes the `.part`, so that file restarts from 0. Completed files are kept. R model-downloader.js:163-175,319-322.
3. A non-transient `model:ensure` failure silently falls back to the Hugging Face hub, caching into IndexedDB. R init-wiring.ts:74-82; inference-worker.ts:141.
4. A GPU choice on a machine without a WebGPU adapter (wasm) skips the store and always uses the hub. R CaptureApp.tsx:214.
5. `--no-model-store` uses the hub path. R preload.js:12.
6. If IndexedDB evicts the hub copy, the next launch downloads the whole model again. R model-store.js:4-8.
7. When fp16 is condemned (2 capability strikes in a session), the app downloads fp32 (2.4 GB). Once fp16 loads again, the prune deletes fp32. A machine that flaps between the two downloads fp32 repeatedly. R fp16-verdict.ts:1-18; model-store.js:105-132.
8. ORT wasm comes from the CDN on every launch unless Chromium's HTTP cache holds it, so the GPU engine is not offline-safe. R backend.js:54-61; offline behaviour A (never tested).
9. The portable exe re-extracts the bundle, CPU model included, on every launch. That is about 708 MB of writes, not a download. D FULL_SCAN.md MP-01.

### Target contract
**The choice and the files persist. Launch reads the choice, checks file sizes and points at the files. Only two things touch the network: an explicit Install/Repair, or a source the user switched on.**

On-disk layout (the root is unchanged, so `model-server.js` needs no change):
```
%LOCALAPPDATA%\mvp-echo-toolbar\models\
  installed.json                          install records (same atomic writer + .bak as engine-state)
  encoder-model.fp16.onnx, vocab.txt, …   v2 files keep today's names (adopted, never moved)
  phonon25__encoder-model.fp16.onnx, …    new WebGPU models: <storeKey>__<upstream name>, flat, served
  cpu\fluidpro\encoder-model.int8.onnx(.data), decoder.int8.onnx(.data), joiner.int8.onnx(.data), vocab.txt
  cpu\redux\…                             new CPU models: own folder, upstream names, never served
  *.part                                  in-flight only
```
Why two shapes:
- ONNX graphs name their weight file inside the graph. V: the Fluid graphs reference `encoder-model.onnx.data` and `decoder_joint-model.onnx.data`.
- parakeet.js takes the URL separately and keys the external data on `filenames.encoder|decoder + '.data'` (R parakeet.js:206-217). GPU files can therefore be renamed, as long as `filenames` keeps the upstream names.
- Native ORT in sherpa looks for `.data` next to the graph, under that name (A). So CPU files keep their names, each model in its own folder.
- Why prefixes: v2 `vocab.txt` is 10,409 B, but Phonon's and Fluid's are 93,939 B (V). In one flat folder they would overwrite each other and loop on size mismatch.

Install record, one per `modelId/variant`:
```json
{"schema":1,"records":{"webgpu-phonon-2.5-en/fp16":{"version":"2026-10-25","files":[{"store":"phonon25__encoder-model.fp16.onnx","bytes":1239032439,"sha256":"9a53f3ac…"}],
 "installedAt":"…","source":"mirror:…/models-phonon25-2026-10-25","verifiedAt":"…","adopted":false,"lastUsedAt":"…"}}}
```
- **Launch check.** For the selected model's record only: every file exists and its size equals `bytes`. Filesystem only, no hash, no network; this costs the same as today's `isComplete`. On pass, CPU gets a folder path and GPU gets loopback URLs. On fail, the catalog marks the model `damaged` or `missing`. The selection never changes (C3).
- **Repair rules.**
  - (a) Only the failing files are fetched: each goes to `.part`, is sha256-checked, then renamed over the bad file. A good file is never touched.
  - (b) Automatic repair runs only for the selected model, only from the configured source and only when online. Offline, the model stays failed with a reason until the user clicks Retry or relaunches.
  - (c) A load failure never deletes and never downloads. It starts a background sha256 verify: a mismatch marks the model `damaged` with a Repair button; a match keeps the load error.
  - (d) Adopted records get one background sha256 at idle after their first successful load. A mismatch marks the model `damaged`; nothing is deleted.
  - (e) Prune touches only variants of the same model, only after the replacement loaded this session (today's rule, R model-store.js:121-132), and only files no other record lists.
- **Offline launch.** It needs four things: the record (local), the stat check (fs), the loopback server, and ORT wasm from local files. The last is a new fix: copy the `onnxruntime-web` dist into the build and set `ort.env.wasm.wasmPaths` to it. Acceptance: on Windows with the network disabled, a cold launch on each engine dictates and `--diag` shows no outbound request.

## 2. Model registry

Where it lives:
- **Data:** `app/stt/model-registry.json`, shipped in asar. **Code:** `app/stt/model-registry.js` (loader, validator, `get`, `forEngine`, `filesFor`, `storePath`).
- No registry is fetched at run time (privacy, offline use, supply chain). A new model ships with an app update.
- Rows are never deleted. Obsolete rows get `status:"retired"`, so a saved id always resolves.
- Remote ids are not in the registry: the server owns them, as today (D model-wiring-plan.md).

| Field | Meaning |
|---|---|
| `id` | Keeps the prefix routing: `local-*` or `webgpu-*` (R engine-state.js:44-48). Existing `local-fast` and `webgpu-parakeet-0.6b` are unchanged |
| `engine`, `loader` | `local`: `sherpa-nemo-ctc` (today), `sherpa-transducer`, `sherpa-cohere`, `cactus`. `webgpu`: `parakeet-js`, `earshot`, `whistle-js`. The validator knows which loaders exist in this build |
| `status`, `statusReason` | `ready` / `experimental` / `unavailable` / `retired`; the reason is shown verbatim |
| `label`, `publisher`, `languages`, `version` | Display. `version` changes only when the files change |
| `storeKey` | Short unique key. v2 uses `""` (legacy names) |
| `variants.<v>.files[]` | `{name (upstream), key or arg (encoderUrl / encoderDataUrl / decoderUrl / decoderDataUrl / tokenizerUrl, or --encoder…), bytes, sha256, parts?}` |
| `loaderOptions` | e.g. `{nMels:128, subsampling:8}` for parakeet.js (R parakeet.js:127-145) |
| `requires` | `{backend, shaderF16, minVramMB, ramMB, sherpaMin}`. All advisory: WebGPU cannot measure free VRAM (D BRIDGE.md:191-193). Unknown is `null` and shows "not measured" |
| `licence` | `{spdx, attribution (exact credit string), url, notice}`. Gate fails without it; NOTICE is generated from it |
| `upstream`, `mirror` | `{repo, revision}` (used only when the user enables the HF source), plus our release tag |
| `measured` | Harness numbers (WER, s per 5 s clip, per PC) or absent. Replaces the literal "98%" and star ratings (R SettingsPanel.tsx:30-47) |

**How the picker is built.** `model:catalog` joins registry rows, install records and the live engine-state, then appends the remote server list (unchanged `remoteAdapter.listModels`). Groups: **CPU (this PC)**, **GPU – WebGPU (this PC)**, **Server (URL)**. Each card shows:
- label, publisher, languages;
- download size and size on disk;
- a status chip: Installed / Not installed / Queued / Downloading 47% / Damaged / Experimental / Unavailable (reason);
- a licence line, e.g. "CC-BY-4.0 · Fluid Speech Pro by FluidVoice · licence";
- a requirements line, e.g. "Runs in the bundled sherpa-onnx CPU engine", or "WebGPU + shader-f16; GPU memory not measured";
- measured numbers only, from the harness;
- actions: Install / Use / Cancel / Retry / Remove / Verify.

`unavailable` rows sit in a collapsed "Not available in this version" list and cannot be installed.

**The one-row test (adding a model in six months, when its loader already exists):**
1. Run `scripts/mirror-model.mjs <repo>@<rev> --key x`. It fetches upstream, checks sha256 against the HF LFS metadata or the GitHub asset digest (both APIs expose them, V), uploads to a release tag, and prints the row. Small non-LFS files have no HF hash (V), so the script computes theirs.
2. Paste the row with `status:"experimental"`.
3. Run `npm run gate`. The validator checks: prefix rule, unique ids and store names, licence present, every file has bytes and sha256, loader known.
4. Run the harness, then flip the row to `ready` on the evidence.

No code changes. A new loader is code, not a row.

## 3. Per-model integration

Runnable today = what has actually been shown. Work: S ≤ 1 day, M 2-4 days, L ≥ 1 week (A).

| Row id | Loader / runtime | Files to ship | Runnable today? | Work | Risk | Licence obligation | Status in WP1 |
|---|---|---|---|---|---|---|---|
| `local-fast` (110m CTC, control) | sherpa-nemo-ctc, existing args (R local-sidecar-adapter.js:113-118) | bundled 0.13 GB | Yes, shipped (D BRIDGE) | row only | — | CC-BY-4.0 attribution | ready |
| `webgpu-parakeet-0.6b` (v2, control) | parakeet.js `fromUrls` | fp16 1.25 GB · fp32 2.49 GB · int8 0.66 GB (R MANIFEST sums) | Yes, store path verified on Windows 2026-08-17 (D preload.js:7-11) | row + adopt | — | CC-BY-4.0 | ready |
| `webgpu-phonon-2.5-en` | parakeet.js `fromUrls`, no new loader | community export `mrfakename/phonon-2.5-english-webgpu-weights`: fp16 enc 1,239,032,439 + dec_joint int8 18,202,001 + vocab 93,939 = **1.26 GB**; fp32 2.55 GB (V) | **Not in-app.** Same layout as v2, and the fp32 `.data` is byte-identical in size to v2's (2,435,420,160) (V). Decoder graph carries every IO name parakeet.js feeds (V, string scan). The community Space runs it on WebGPU with ORT-web 1.30 and its own TDT loop (V worker.js), not parakeet.js 1.4.4 / ORT 1.24.1 | S + probe | One-person export (pin sha256). 9-set WER 7.05 vs v2 6.93 (D landscape), so it may not beat the control | CC-BY-4.0: credit Fermion Research + exporter; ship its NOTICE (V exists) | experimental |
| `local-phonon-2.5-en` | none: Fermion's `.fsq` engine is a Python package (D); its ONNX uses a combined decoder_joint that the sherpa transducer loader does not take (A) | — | No | L (our own sherpa export) | — | as above | unavailable |
| `local-fluid-speech-pro` | **sherpa-transducer (new args builder, existing binary)**: `--encoder --decoder --joiner --tokens --model-type=nemo_transducer` (D sherpa docs via wiring plan) | int8 enc 745,971,712 (+0.96 MB graph) + dec 47.3 MB + joiner 6.6 MB + vocab = **~0.80 GB** (V) | Not in-app. The card claims sherpa support (D). Bundled 1.12.x loads it: **N**. vocab.txt usable as sherpa tokens: A | S-M | v3-derived int8: sherpa #4509 "v3 INT8 drops speech" (D landscape). Accuracy check required | CC-BY-4.0 + credit "Fluid Speech Pro by FluidVoice" (D) | experimental |
| `webgpu-fluid-speech-pro` | parakeet.js `fromUrls` with `decoderDataUrl` (supported R parakeet.js:214-217; our manifest never sets it R model-store.js:44-71) | **fp32 only**: enc 2,594,971,648 + graph + dec_joint 72.5 MB + vocab = **~2.67 GB**. No fp16 published (V) | Not in-app; graph IO names match (V) | S row (parts > 2 GB); M if we convert to fp16 | Too big for the 1650's 4 GB (v2 fp32 already uses 58%, D) | as above, and mark any conversion as ours | experimental, 3090-class only |
| `local-parakeet-redux` | sherpa-transducer | official archive 327,703,955 B with published sha256 (V). We mirror the extracted files (~0.67 GB unpacked, D) | Not in-app | S once Fluid's builder exists | sherpa int8 English WER 13.86 vs 7.62 fp32 (D wiring plan, PR 4168); not on the leaderboard (D). Likely loses to `local-fast` | CC-BY-4.0 | experimental |
| `webgpu-parakeet-redux` | none: Photon runtime only; no fp16/fp32 ONNX on HF (V search) | — | No | — | — | — | unavailable |
| `local-cohere-nano` | sherpa-cohere: **needs sherpa newer than v2.0.4**. PR 4481 merged 2026-12-12; master is 26 commits ahead of v2.0.4; no tag (V). Flags: N | official int8 archive 515,904,224 B (V) | No (no released runtime) | M (new exe + args) | Unreleased runtime; language and punctuation issues #4492/4493/4520 (D) | Apache-2.0: licence + NOTICE | unavailable ("needs sherpa-onnx > 2.0.4") |
| `webgpu-cohere-nano` | **new loader**: port of Earshot (ORT encoder + custom WGSL decoder) (D) | q4: enc-fp16 `.data` 213 MB + `decoder.bin` 57.7 MB + align 14.5 MB + graphs ≈ **0.29 GB** (V) | No | L | One-person q4 conversion; MatMulNBits on ORT-web 1.24: A | Apache-2.0 (weights; Earshot code if ported) | unavailable (later phase) |
| `local-whistle` / `webgpu-whistle` | **new loader** both ways. `.cact` is the Cactus C++ engine (D). The community WebGPU Space uses its own `whistle.js` + `whistle.pack` (17 MB) + small ONNX graphs (V) | 16.9 MB (V) | No | L each | Architecture N; English WER N (not on the board, D) | Apache-2.0 | unavailable |

Remote URL: unchanged. Its ids, `/v1/models` listing and switch stay server-side (D model-wiring-plan.md:44).

**Decision on non-runnable models.** They are configurable in the registry and visible in the picker, but marked `unavailable` with the missing runtime named. They become `experimental` only in the release that adds their loader (Phase 5, one runtime per release). An `experimental` row becomes installable only after its P0/P3 probe passes on at least one PC; it becomes `ready` after the harness passes on both PCs. This follows rule of evidence 2: nothing is on by default until verified.

**The "under ~1 GB" expectation is false for the GPU packages** (V sizes): v2 fp16 1.25 GB, Phonon fp16 1.26 GB, Fluid fp32 2.67 GB. Everything on the CPU side is ≤ 0.8 GB. At the measured 29.9 MB/s from GitHub (D model-store.js:16-19), 1.26 GB takes about 42 s.

## 3b. Per-model loader table (all five requested models)

Authoritative for WP1, WP3 and WP5. It extends §2's loader list with `remote-http` and states which loaders are stubs. Every row below gets a registry row, a loader module and a Settings card (WP6 picker: `experimental` rows sit in their engine group with a chip; `unavailable` rows sit under "Not available in this version" with the reason shown verbatim). **Defaults do not change:** only the two controls are `ready`.
- **Supersedes one sentence in §3.** In this build an `experimental` row can be installed and selected behind an "Experimental" confirm, because GOALS Step 2 tests install, select and dictate per model on Windows. Nothing becomes a default (§6 bar 2).
- **Install source for the Windows tests.** No model is mirrored yet (WP7 has not run), so those tests set Source = Hugging Face, pinned to `revision` (A: mirror upload is a maintainer step).

**Loader modules (one file per loader name)**
| Loader | Engine | Module (owner) | Runtime in this build | Live mode (§3c) |
|---|---|---|---|---|
| `sherpa-nemo-ctc` | local | `app/stt/adapters/loaders/sherpa-nemo-ctc.js` (WP3) | Yes, bundled exe. Args byte-identical to R local-sidecar-adapter.js:113-118 | text |
| `sherpa-transducer` | local | `app/stt/adapters/loaders/sherpa-transducer.js` (WP3) | Exe yes. Bundled 1.12.x takes transducer flags: N (P0) | text |
| `sherpa-cohere` | local | `app/stt/adapters/loaders/sherpa-cohere.js`, stub (WP3) | No: needs sherpa > v2.0.4 (V §3) | — |
| `cactus` | local | `app/stt/adapters/loaders/cactus.js`, stub (WP3) | No (D §3) | — |
| `remote-http` | remote | existing `app/stt/adapters/remote-adapter.js` | Yes | text |
| `parakeet-js` | webgpu | `app/renderer/app/webgpu/loaders/parakeet-js.ts` (WP5): today's load path moved out of R inference-worker.ts:53-183 (`init`) | Yes, parakeet.js 1.4.4 `fromUrls` | timestamps |
| `earshot` | webgpu | `app/renderer/app/webgpu/loaders/earshot.ts`, stub (WP5) | No (L port, D §3) | — |
| `whistle-js` | webgpu | `app/renderer/app/webgpu/loaders/whistle-js.ts`, stub (WP5) | No (D §3) | — |

Shared files:
- CPU (WP3): `app/stt/adapters/loaders/index.js` (name → module), `unavailable.js` (stub factory), `sherpa-process.js` (today's spawn, timeout and parse code, R local-sidecar-adapter.js:112-212, moved unchanged).
- WebGPU (WP5): `app/renderer/app/webgpu/loaders/index.ts`, `unavailable.ts`.
- WP1's `model-registry.js` holds only the names table `LOADERS = {name: {engine, runtime, reason}}`. Validator rule: `runtime:false` ⇒ `status` is `unavailable` or `retired`.
- A test checks that the `LOADERS` names equal each index's keys.

**Adapter contract.** It uses the stt.md shapes, and loaders never throw.
| Call | Real loader | Stub loader, or a row that cannot run |
|---|---|---|
| CPU `transcribe(audioPath, ctx)`. WebGPU `load(spec)`, then `model.transcribe(pcm, rate, {words})` | `{success:true, text, processingTime}`; WebGPU `load` → `{ok:true, model}` | CPU: resolves `{success:false, text:'', error:<reason verbatim>, code}`. WebGPU: `load` resolves `{ok:false, code, error}`. `code` is one of `loader-unavailable`, `model-unavailable`, `not-installed`, `damaged`. Never spawns, fetches, reads the audio or touches the store |
| `isAvailable()` | `true` when the runtime is present and the installed files pass the launch check (§1) | `false` |
| `getHealth()` | `{gpu, model:<row id>, status:'ready'\|'loading'\|'missing'\|'damaged', reason:null}` | `{gpu:null, model:<row id>, status:'unavailable', reason}` |

How it maps onto today's code:
- **Ask first.** `loadability(row, record)` (WP1, pure) returns `{ok:true}` or `{ok:false, code, reason}`. Every caller asks it first: the catalog chips; the install preflight (WP2); `engine:switch-model`, which refuses non-selectable rows with `{success:false, error:reason}` (WP3); `LocalSidecarAdapter.transcribe` (WP3); and init-wiring, before any worker exists (WP5). Through the UI, an `unavailable` row cannot become the selection. The stubs are the second line of defence, for a saved id whose row was demoted later (C3: it stays selected and fails honestly).
- **The engine port does not change.** `LocalSidecarAdapter` turns `{success:false}` into an Error carrying `.code`; the port already documents "throws on unrecoverable failure" (R engine-port.js:76). `EngineManager.processAudio` already catches it (R engine-manager.js:591-600) and now adds `code` to its `{success:false, error}` result. That is one catch and no new throw paths.
- **WebGPU failures are not capability strikes.** The worker posts `{type:'error', phase:'loader', code, message}`. The orchestrator reports `webgpu:model-failed {kind:'unknown', phase:'loader'}`, never `capability`, so a stub can never count as an fp16 strike (R fp16-verdict.ts:1-18).
- **No model ids or file names in loader code.** Args and URLs come from `row.variants[v].files[]` (`arg` or `key`), so the GOALS no-names test covers both loader folders.
- **Tests.** WP3 `test/cpu-loaders.test.js`; WP5 `test/webgpu-loaders.test.mjs`.
  - Each stub returns the shapes above and calls no spawn or fetch (checked with injected spies).
  - The CTC args are byte-identical to today's.
  - The transducer args match a Fluid fixture row.

**Rows: identity and load spec** (marks as in §3; `<dir>` comes from `storePath`)
| Row id | engine | loader | storeKey / variants | Args or load spec (built from the row) | Files and bytes |
|---|---|---|---|---|---|
| `local-fast` (control) | local | sherpa-nemo-ctc | `""` bundled / int8 | `--nemo-ctc-model=<dir>/model.int8.onnx --tokens=<dir>/tokens.txt --num-threads=4 <wav>` (R local-sidecar-adapter.js:113-118) | model.int8.onnx 131,652,171 (V) + tokens.txt, bundled |
| `webgpu-parakeet-0.6b` (control) | webgpu | parakeet-js | `""` / fp16, fp32, int8 | `fromUrls({encoderUrl, encoderDataUrl?, decoderUrl, tokenizerUrl, filenames?})` (R inference-worker.ts:62-69) | fp16 1.25 GB · fp32 2.49 GB · int8 0.66 GB (R MANIFEST) |
| `remote-server` (group row, not selectable) | remote | remote-http | — | Ids from the server's `/v1/models`, unchanged | none |
| `local-cohere-nano` | local | sherpa-cohere (stub) | `cohere-nano` / int8 | Flags N; the stub carries none | official int8 archive 515,904,224 (V); extracted names N |
| `webgpu-cohere-nano` | webgpu | earshot (stub) | `cohere-nano-gpu` / q4 | When ported (A): `{encoderUrl, encoderDataUrl, decoderBinUrl, alignUrl, tokenizerUrl}` | enc-fp16 `.data` 213 MB + `decoder.bin` 57.7 MB + align 14.5 MB + graphs ≈ 0.29 GB (V) |
| `local-fluid-speech-pro` | local | sherpa-transducer | `fluidpro` / int8 (`cpu\fluidpro\`) | `--encoder=<dir>/encoder-model.int8.onnx --decoder=<dir>/decoder.int8.onnx --joiner=<dir>/joiner.int8.onnx --tokens=<dir>/vocab.txt --model-type=nemo_transducer --num-threads=4 <wav>` (flags D; names D §1) | enc `.data` 745,971,712 + 0.96 MB graph, dec 47.3 MB, joiner 6.6 MB, vocab ≈ 0.80 GB (V) |
| `webgpu-fluid-speech-pro` | webgpu | parakeet-js | `fluidpro-gpu` / fp32 only | `fromUrls({encoderUrl, encoderDataUrl, decoderUrl, decoderDataUrl, tokenizerUrl, filenames:{encoder:'encoder-model.onnx', decoder:'decoder_joint-model.onnx'}})`, `encoderQuant:'fp32'`. `loaderOptions` keys per R parakeet.js:127-145; values A until probed | enc `.data` 2,594,971,648 (in parts, > 2 GB) + graph, dec_joint 72.5 MB, vocab ≈ 2.67 GB (V) |
| `local-parakeet-redux` | local | sherpa-transducer | `redux` / int8 (`cpu\redux\`) | Same builder as Fluid; file names A (archive listing not read) | archive 327,703,955 with published sha256 (V); ≈ 0.67 GB unpacked (D) |
| `webgpu-parakeet-redux` | webgpu | parakeet-js | `redux-gpu` / — | — (no export exists) | none (V: no fp16/fp32 ONNX) |
| `local-phonon-2.5-en` | local | sherpa-transducer | `phonon25-cpu` / — | — (no export exists) | none |
| `webgpu-phonon-2.5-en` | webgpu | parakeet-js | `phonon25` / fp16, fp32 | `fromUrls({encoderUrl, decoderUrl, tokenizerUrl, filenames:{encoder:'encoder-model.fp16.onnx', decoder:<upstream dec_joint name>}})`; fp32 adds `encoderDataUrl`. Variant chosen by today's fp16 verdict | fp16: enc 1,239,032,439 + dec_joint int8 18,202,001 + vocab 93,939 = 1.26 GB; fp32 2.55 GB (V). Decoder file name A |
| `local-whistle` | local | cactus (stub) | `whistle` / — | — | `.cact` 16.9 MB (V) |
| `webgpu-whistle` | webgpu | whistle-js (stub) | `whistle-gpu` / — | — | community `whistle.pack` 17 MB + small ONNX graphs (V) |

**Rows: evidence, WP1 status and what flips it** (status text is shown verbatim in the card)
| Row id | Verified | Not verified | WP1 status · UI text | Windows test that flips it |
|---|---|---|---|---|
| `local-fast` | Shipped (D BRIDGE) | — | ready | Regression only: harness unchanged |
| `webgpu-parakeet-0.6b` | Store path on Windows 2026-08-17 (D preload.js:7-11) | Adoption relaunch | ready | After `adoptLegacy`: relaunch on both PCs makes zero downloads (log) |
| `local-cohere-nano` | Archive exists; runtime merged after v2.0.4, no tag (V) | Flags, speed, punctuation (#4492/4493/4520) | unavailable · "Needs a sherpa-onnx release newer than v2.0.4. Cohere support is merged upstream but not yet released." | None this release. Once a tagged sherpa ships: P0(a) with that exe on XPS + 3090, 3 seam clips → experimental in that release (D2) |
| `webgpu-cohere-nano` | File sizes (V) | MatMulNBits on ORT-web 1.24 (A); Earshot port (L) | unavailable · "Needs the Earshot WebGPU decoder, which this version does not include." | None this release (P5). Pre-check: Earshot demo in Chrome on both PCs (loads? GPU memory) |
| `local-fluid-speech-pro` | Sizes (V); card claims sherpa (D) | Loads in bundled 1.12.x (N); vocab.txt as tokens (A); int8 accuracy (#4509) | experimental · "Experimental: not yet tested in this app. Runs on the built-in CPU engine (sherpa-onnx transducer)." | P0(a): bundled exe, then v2.0.4, transducer flags, 3 seam clips, XPS + 3090. No load → unavailable "Needs sherpa-onnx v2.0.4" (D2). Loads → P4 harness on both PCs → ready |
| `webgpu-fluid-speech-pro` | Sizes; graph IO names match (V) | Loads in parakeet.js 1.4.4; VRAM; speed | experimental · "Experimental: not yet tested in this app. 2.67 GB download, fp32 only; needs a GPU with 8 GB or more." | P3 on the 3090: install, select, dictate 3 clips, Task Manager GPU memory, quit + offline relaunch with no download. Load fails → unavailable with the logged reason |
| `local-parakeet-redux` | Archive + sha256 (V) | Loads in 1.12.x (N); int8 WER 13.86 (D) | experimental · "Experimental: not yet tested in this app. Its int8 CPU build is reported to be less accurate than the full model." | P0(a), as for Fluid CPU |
| `webgpu-parakeet-redux` | No WebGPU export (V search) | — | unavailable · "No WebGPU build exists. Parakeet Redux is published only for Moondream's Photon runtime." | None (needs our own export, P5) |
| `local-phonon-2.5-en` | — | sherpa export (A: combined decoder_joint) | unavailable · "No CPU build for this app. Phonon's CPU engine is a Python package and no sherpa-onnx export is published." | None (our sherpa export, P5) |
| `webgpu-phonon-2.5-en` | Same layout as v2; decoder IO names (V); Space runs on ORT-web 1.30 (V) | In-app on parakeet.js 1.4.4 / ORT 1.24.1 (N) | experimental · "Experimental: not yet tested in this app. Community WebGPU export (1.26 GB)." | P0(b) Space in Chrome on both PCs; P3 in-app fp16 on the XPS (4 GB fit) and the 3090; quit + offline relaunch |
| `local-whistle` | `.cact` size, licence (V) | Engine, WER (N) | unavailable · "Needs the Cactus engine, which this version does not include." | None (Cactus sidecar, P5) |
| `webgpu-whistle` | Community pack + graphs (V) | Runtime, WER (N) | unavailable · "Needs the Whistle WebGPU runtime, which this version does not include." | None in-app (P5). P0(b): community Space in Chrome informs it |

Open for the maintainer: (1) the experimental-installable rule above; (2) unavailable rows are visible but cannot be selected (recommended; "selectable" in GOALS read as "selectable once runnable").

## 3c. Live transcribe and second keybind design

**Bottom line.**
- A second global shortcut, **Ctrl+Alt+Shift+Z** (`CommandOrControl+Alt+Shift+Z`), toggles a live session. It goes through the same registration, failure and press-receipt code as Ctrl+Alt+Z.
- The session records raw PCM and transcribes rolling chunks on the selected engine. Partial text appears in the popup without taking focus.
- On stop, the stitched text goes through the same verified clipboard path.
- Batch dictation changes in one place only: a guard that refuses a dictation press while a live session runs.
- None of the models streams natively (Cohere card: no streaming; the others NF, D landscape). "Live" therefore means short offline transcriptions.

**What exists today (reused, not duplicated)**
| Piece | Where (R) | Live reuses it as |
|---|---|---|
| Default and config key | `DEFAULT_SHORTCUT` main-simple.js:114; app-config `shortcut` :117-145; rule lifecycle.js:38-44 | New key `liveShortcut`, same rule |
| Register: malformed → fallback; taken → reported, not worked around | `registerShortcut` lifecycle.js:69-80; called main-simple.js:1126-1146, before engine init | Same function, second call |
| Failure path | `trayManager.setHotkeyProblem` :1139 (tray-manager.js:143-146,191-199); `verifyHotkey` :547-560 on resume, unlock and second launch (:214,:563-572); `hotkey:get-status` :1370-1374 → popup banner (PopupApp.tsx:90-102, state-signal.ts:133-136) | `verifyHotkey` loops both keys. Live failure → its own tooltip suffix and banner. **`hotkey:get-status` keeps its exact shape** (test/d-main-lifecycle.test.js:711 asserts it with deepStrictEqual) |
| Press gates and receipt | `onHotkey` :1074-1124 (quitting, 500 ms debounce, engine ready, capture window up); `sendToggle`/`confirmPress` :464-494; preload acks `capture:toggle-received` (preload.js:29-37) | Same gates, own debounce flag. `sendToggle(win, kind)` picks the channel; press ids are shared |
| Clipboard | `copy-to-clipboard` writes, reads back and retries (main-simple.js:1267-1281); bell only on a verified copy, empty → nothing written (CaptureApp.tsx:679-704) | Same call, same signals |
| Raw PCM capture | AudioWorklet into `pcmChunks` (AudioCapture.ts:713-786), 16 kHz context (:418-436); resample only if not honoured (:1022-1052) | Read-while-recording tap (below) |
| GPU worker | No request ids; replies matched by type (inference-orchestrator.ts:391-430), so one transcribe at a time. Above 30 s it chunks with word de-dup (inference-worker.ts:229-260; chunk-plan.ts:14,61-75) | One chunk in flight; chunks ≤ 21 s stay on the single-shot path |
| CPU sidecar | One sherpa process per call; model reloaded each time (local-sidecar-adapter.js:97-181); logs sizes only (:152-154) | Per-chunk WAV, longer chunks |
| Settings | No shortcut control (V: grep of SettingsPanel.tsx). `app-config:set` saves `shortcut` but does not re-register (main-simple.js:1456-1484), so a change applies at restart | Display only, same restart rule |

**Shortcut choice: `CommandOrControl+Alt+Shift+Z`, label "Ctrl+Alt+Shift+Z"** (via `shortcutDisplayLabel`, lifecycle.js:82-86).
- **Distinct from the dictation key.** It does not collide with Ctrl+Alt+Z: Windows hotkeys match the exact modifier set (A; Windows test: press each and check the log names the right one).
- **Mnemonic.** Same key: "Z dictates, add Shift for live". One hand.
- **Same exposure as Ctrl+Alt+Z.** Neither key is a Windows system shortcut (A). On AltGr layouts Ctrl+Alt = AltGr, so both keys share that exposure.
- **If it is taken,** `register` returns false (V Electron docs). The existing path then reports it; we never bind a different key (lifecycle.js:64-65).
- **Same as the dictation key?** If `liveShortcut` equals the registered dictation accelerator (case and `CmdOrCtrl` alias ignored), live is not registered. Its status then says "Off: same as the dictation hotkey".
- Alternative if the maintainer prefers three keys: `CommandOrControl+Alt+X`.

**Main process (WP8b)**
- **`main-simple.js`**
  - `DEFAULT_LIVE_SHORTCUT`, plus `liveShortcut` in the defaults at :119-122.
  - `hotkey` (:238) becomes `hotkeys = {dictate, live}`, each `{accelerator, handler}`.
  - The `onHotkey` body becomes `makeHotkeyHandler(kind)`, with its own debounce flag. The dictate log lines stay byte-identical.
  - `verifyHotkey` and `healthCheck` loop over both. Dictate → `setHotkeyProblem` (unchanged); live → `setLiveHotkeyProblem`.
  - New handler `hotkey:get-live-status` → `{label, registered, reason}`.
  - `will-quit` `unregisterAll` (:1218,:1232) already covers both.
- **`lifecycle.js`**
  - `APP_CONFIG_RULES.liveShortcut`.
  - Pure `liveShortcutPlan(config, dictateAccelerator, defaultLive)` → `{wanted, fallback, skip: null | 'same as the dictation hotkey'}`.
  - Pure `sameAccelerator(a, b)`.
- **`tray-manager.js`**: `setLiveHotkeyProblem(label)` appends "· live hotkey <label> not working" to the tooltip. It never changes the icon: "Ready" is a claim about the dictation key (tray-manager.js:193).

**Renderer flow (WP8c): live state machine** (refs in `use-live-transcribe.ts`; CaptureApp has no visible UI)
| Phase | Enter on | Does | Leaves on |
|---|---|---|---|
| idle | — | — | Live press. Refused when a dictation is busy (`busyStarting`/`busyProcessing`, or new `liveBlockedByDictation` while recording), or when `planCapture` is blocked (same `refusalSignal`, CaptureApp.tsx:969-977). The plan is frozen at start, as in batch |
| starting | Live press accepted | `startRawRecording()` on **every** engine (batch CPU/remote stays webm); signal `liveRecording`; `live:update {active:true}` | Start resolves → live; fails → `micErrorSignal`, idle; start watchdog as batch |
| live | Mic up | `onPcmProgress` → `session.onAudio`; "talk now" cue via `onCaptureReady` routed here; auto-stop at 590 s, warning cue at 540 s (same constants, CaptureApp.tsx:37-39) | Live press, auto-stop, `onCaptureLost` (salvage rule `shouldSalvage`, recording-job.ts:244-249), terminal chunk error |
| finishing | Stop | `stopRawRecording()` → final chunk from the returned 16 kHz PCM; wait for the in-flight chunk; copy; `webgpu:store-transcription` (engine-manager.js:969-982, engine label `live · <engine> (<model>)`); signals `delivered` / `copyFailed` / `nothingHeard`, or new `livePartlyFailed`; `live:update {active:false}` | Done → idle. Bounded by `safetyTimeoutMs(duration)` (recording-job.ts:79-81) |

Batch unchanged:
- One guard at the top of the toggle handler (CaptureApp.tsx:924): `if (live.isActive()) { signal(busyLive); return; }`.
- `retryLast`'s `canRetry` (:839) also treats live as busy.
- The existing tests stay untouched.

**Rolling chunks and stitching.** The constants live in `live-config.ts` (WP8a) and are all A until P4 timing.
| Mode | Used by | chunk | overlap | hold-back | snap window | max chunk | Why |
|---|---|---|---|---|---|---|---|
| `timestamps` | WebGPU `parakeet-js` (words via `returnTimestamps`, R parakeet.js:1019-1077) | 3 s | 1.0 s | 0.3 s | 0.8 s | 20 s | 4 s window ≈ 0.3 s on the 1650 at 12.6x (D BRIDGE.md:125-141) |
| `text` | CPU sherpa loaders | 8 s | 0 | — | 1.5 s | 20 s | One process + model load per chunk (R local-sidecar-adapter.js:111-131); load time not measured |
| `text` | Remote | 6 s | 0 | — | 1.5 s | 20 s | One HTTP round trip per chunk; server speed unknown |
| `none` | Future loader that declares it; none today | — | — | — | — | — | Record raw PCM; transcribe once at stop. Tray: "Live preview not available for this model" |

The algorithm, step by step:
1. **Cut point.** A chunk is due when `chunk` seconds of new audio exist and nothing is in flight. The cut snaps to the quietest 100 ms frame (lowest RMS) in the last `snap` seconds. This is analysis only: the PCM sent is unchanged (raw-PCM rule; a test checks the input is byte-identical after analysis).
2. **One chunk in flight.** If audio arrives while a chunk is in flight, the next chunk takes all pending audio (coalesce), up to `max chunk`, where the cut is forced. 21 s stays under the worker's 30 s chunk threshold (chunk-plan.ts:14).
3. **Timestamps mode.** Chunk audio = `[prevCut − overlap, cut]`.
   - Words are moved to absolute time (`+ fromS`).
   - Drop words starting before `committedEnd − seamTol` (0.25 s).
   - Drop a seam word that is the same normalised word (lower case, punctuation stripped) and starts before `lastCommitted.end + seamTol`.
   - Commit words that end at or before `cut − holdback`. The rest are tentative (shown grey) and are re-heard whole in the next chunk's overlap.
   - The final chunk commits everything.
   - Final text = `joinWords(dedupeOverlappingWords(committed))` (reuses chunk-plan.ts:61-75).
4. **Text mode.** No overlap, so seams have no duplicates. Chunk texts are joined with one space. There is no casing or punctuation repair, because that would change words (paste rule: "no semantic changes").
5. **Failures.**
   - A transport, timeout or run failure marks that chunk failed. Its span is a gap and later chunks still run. At stop the stitched text is still copied and the signal says part was not transcribed.
   - A terminal code (`loader-unavailable`, `model-unavailable`, `not-installed`) ends the session at once and shows the reason.
   - The full recording is kept for tray Retry on WebGPU only: today's `deliver` routes `job.pcm` to the GPU path (CaptureApp.tsx:608). Gap: CPU/remote live failures are not held.
6. **Sample rate.** If the context is not 16 kHz, each chunk goes through `resampleTo16k`, extracted verbatim from AudioCapture.ts:1022-1052 (the stop path calls the same function). A: Chromium honours 16 kHz on both PCs; the log line at :436 tells.
7. **Expected latency.** First partial ≈ chunk + transcribe time (≈ 3.3 s GPU, ≈ 8 s+ CPU). The paste's "≤ 200 ms first partial" (2026-model-candidates.md:64) is not a goal of this design.
8. **Parakeet.js streaming not used.** parakeet.js has a `StatefulStreamingTranscriber` (R parakeet.js:1205-1371). It carries only decoder state and gives no encoder context or stitching, so it is not used; it is a later option.

**Per engine group**
| Group | Per-chunk call | Mode | If the model cannot stream or run |
|---|---|---|---|
| WebGPU worker | Renderer: `orchestrator.transcribe(copy, 16000, {words:true})` (WP5 hook). Serialised; batch is never concurrent (mutual exclusion) | timestamps | Unavailable GPU rows never load (init-wiring guard), so `planCapture` blocks the press with the existing reason |
| CPU sidecar | `live:transcribe-chunk` → `EngineManager.processPcm` → 16-bit mono 16 kHz WAV (the format ffmpeg makes today, R engine-manager.js:1075-1081) → `_adapterForModel(model).transcribe` (R :324-332). No webm, no ffmpeg | text | Stub loader: the first chunk returns its terminal structured error; the session stops and shows the reason |
| Remote | Same IPC → `remoteAdapter.transcribe(wav, {filename:'chunk.wav', contentType:'audio/wav'})` (today hard-coded webm, R remote-adapter.js:106-108) | text | Server error → chunk failed, session continues. Server accepts WAV: A (test against the maintainer's server) |

**Pure modules (WP8a; no React, DOM, Electron or I/O)**
```ts
// app/renderer/app/live/live-config.ts
export type LiveMode = 'timestamps' | 'text' | 'none';
export interface LiveConfig { mode: LiveMode; chunkS: number; overlapS: number; holdbackS: number; snapS: number; maxChunkS: number; seamTolS: number; minFinalS: number; frameMs: number }
export const LIVE_MAX_S = 590, LIVE_WARN_S = 540;
export function liveConfigFor(engine: 'webgpu' | 'local' | 'remote', loaderMode?: LiveMode): LiveConfig;
// app/renderer/app/live/rolling-chunker.ts
export interface ChunkSpec { seq: number; fromS: number; toS: number; commitFromS: number; final: boolean }
export interface ChunkerState { seq: number; boundaryS: number; inFlight: boolean }
export function initialChunker(): ChunkerState;
export function quietestCutS(win: Float32Array, rate: number, frameMs: number): number; // offset in s; latest frame wins ties; never mutates win
export function nextChunk(s: ChunkerState, capturedS: number, cfg: LiveConfig, readRaw: (fromS: number, toS: number) => { pcm: Float32Array; rate: number }): { chunk: ChunkSpec | null; state: ChunkerState };
export function finalChunk(s: ChunkerState, capturedS: number, cfg: LiveConfig): { chunk: ChunkSpec | null; state: ChunkerState };
export function chunkSettled(s: ChunkerState): ChunkerState;
// app/renderer/app/live/stitch.ts  (TimedWord from ../webgpu/chunk-plan)
export interface StitchState { committed: TimedWord[]; committedEndS: number; tentative: TimedWord[]; text: string; failedChunks: number }
export function initialStitch(): StitchState;
export function sameWord(a: string, b: string): boolean;
export function mergeTimed(s: StitchState, chunk: ChunkSpec, chunkWords: TimedWord[], cfg: Pick<LiveConfig, 'holdbackS' | 'seamTolS'>): StitchState;
export function mergeText(s: StitchState, chunkText: string): StitchState;
export function markFailed(s: StitchState, chunk: ChunkSpec): StitchState;
export function view(s: StitchState, mode: LiveMode): { committed: string; tentative: string };
export function finalText(s: StitchState, mode: LiveMode): string;
// app/renderer/app/live/live-session.ts  (all effects injected)
export function createLiveSession(d: {
  cfg: LiveConfig;
  readRaw(fromS: number, toS: number): { pcm: Float32Array; rate: number };
  to16k(pcm: Float32Array, rate: number): Promise<Float32Array>;
  transcribe(pcm16k: Float32Array, c: ChunkSpec): Promise<{ ok: true; text: string; words?: TimedWord[] } | { ok: false; code: string; error: string; terminal: boolean }>;
  publish(v: { active: boolean; committed: string; tentative: string; seq: number }): void;
  onTerminal(reason: string): void;
  log(line: string): void; // never receives dictated text
}): { onAudio(capturedS: number): void; stop(f: { pcm16k: Float32Array }): Promise<{ text: string; chunks: number; failedChunks: number }>; abort(): void; isActive(): boolean };
```
```js
// app/stt/wav-encode.js (CommonJS, main)
function encodeWav16(pcm /* Float32Array */, sampleRate) /* -> Buffer: 44-byte RIFF header + PCM16 LE mono */
```

**Tests to write**
| File (owner) | Cases |
|---|---|
| `test/live-chunker.test.mjs` (WP8a) | No chunk before `chunkS` · cut snaps to a silent gap at 7.4 s (synthetic PCM) · flat energy → cut at target, latest frame · `fromS = boundary − overlap` (timestamps), `= boundary` (text), clamped at 0 · in-flight → nothing, then one coalesced chunk; forced cut at `maxChunkS` · final chunk even if short; none below `minFinalS` with nothing pending · same cut seconds at 16 kHz and 48 kHz · input byte-identical after `quietestCutS` |
| `test/live-stitch.test.mjs` (WP8a) | Word inside the overlap emitted once · word crossing the cut held back, then committed from the next chunk · ±0.12 s seam jitter on the same word → one copy · real repetition ("very very") kept, within a chunk and across a seam > tolerance apart · final commits held-back words · empty chunk → no change · words empty but text present → appended as text · "Hello," = "hello" at the seam · chunk-relative times moved by `fromS` · text mode: one-space join, empty chunk no-op, repetition across a seam kept · `markFailed` counts and keeps prior text |
| `test/live-session.test.mjs` (WP8a) | `transcribe` never overlaps (late fake) · failed chunk → gap, later chunks run, `failedChunks` reported · terminal code → `onTerminal(reason)`, no further calls · stop waits for in-flight, then final, then `publish({active:false})` · `abort()` drops late results · `none` mode: one call at stop · fixture phrase "zebra quartz" never reaches `log` or `console` |
| `test/wav-encode.test.js` (WP8a) | RIFF/fmt fields (PCM=1, mono, 16000, 16-bit), data size, length 44 + 2n · ±1 clipped · 0.5 → 16383 · no resampling or gain |
| `test/live-hotkey.test.js` (WP8b, l3 harness) | Both keys registered by default · `liveShortcut` = `shortcut` → not registered, status reason · malformed → default · live taken → tray still "Ready (Ctrl+Alt+Z)" with a live suffix; resume re-registers · live press sends `live-shortcut-toggle` with an id; receipt clears the warning · press before engine ready ignored · `hotkey:get-status` shape unchanged |
| `test/live-ipc.test.js` (WP8b) | `live:transcribe-chunk` refuses bad input (not f32, rate ≠ 16000, > 610 s) · writes WAV, routes by model id, deletes temp in `finally` (success and error) · stub loader → `{success:false, code:'loader-unavailable', terminal:true}` · logs carry sizes only · `lastTranscription` untouched · `live:update` forwards to the popup without logging text and calls `showInactive` once |
| `test/live-capture-app.test.mjs` (WP8c, capture-app harness) | Live toggle starts raw PCM on CPU and GPU and stops with the stitched text copied · dictation press during live → `busyLive`, live continues · live press during dictation → refused · dictated text not logged (GPU and engine paths), mirroring j-capture-app.test.mjs:77-130 · existing j-capture-app tests unchanged and passing |
| Additions (WP8c) | `audio-capture.test.mjs`: `readRaw`, `onPcmProgress`, `resampleTo16k` gives the same output as before · `f-state-signals.test.mjs`: new signals · `l3-popup-settings.test.mjs`: live banner and Shortcuts row |

**IPC channels**
| Channel | Direction · payload → reply | Handler | Preload |
|---|---|---|---|
| `live-shortcut-toggle` | main → capture · `pressId` | `sendToggle(win,'live')` in main-simple.js | `electronAPI.onLiveShortcutToggle(cb)`, which acks `capture:toggle-received` first (existing channel) |
| `hotkey:get-live-status` | popup → main · → `{label, registered, reason}` | main-simple.js | `electron.ipcRenderer` allowlist |
| `live:transcribe-chunk` | capture → main · `(ArrayBuffer f32 16 kHz, {model, language, seq})` → `{success, text, processingTime, error?, code?, terminal?}` | engine-manager.js `setupIPC` → `processPcm`. Validates input (electron.md); temp file `mvp-echo-audio-live-*.wav` (swept by R engine-manager.js:1010-1030) deleted in `finally`; sizes-only log | `electronAPI.liveTranscribeChunk(buf, opts)` |
| `live:update` | capture → main · `{active, committed, tentative, seq}` → `{success}` | main-simple.js. First `active`: ensure the popup (as `countdown:update` does, :1385-1415) and `showInactive()` (V Electron docs: shows without focus). `liveActive` suspends hide-on-blur like `countdownActive` (:716-717). Forwards; never logs text | `electronAPI.liveUpdate(v)` |
| `live:partial` | main → popup · same object | — | `electronAPI.onLivePartial(cb)` |

Final-text recall and clipboard reuse `webgpu:store-transcription` and `copy-to-clipboard`, so neither needs a new channel. `test/ipc-contract.test.js` requires both halves of each channel in the same merge (R :78-137).

**Renderer state**
- Capture window: `phaseRef` (`idle | starting | live | finishing`), `planRef` (frozen `CapturePlan`), `sessionRef`, `genRef` (a late result after abort or reset is dropped), `startedAtRef` for timing marks `t_live_first_partial` and `t_live_final` (timing.ts).
- Popup: `livePartial` (`{active, committed, tentative}` or null) and `liveHotkeyStatus`.
- AudioCapture additions (WP8c): `readRaw(fromS, toS)`; `onPcmProgress(capturedS)`, throttled to 100 ms; exported `resampleTo16k`. The existing `capturedSeconds()` (:859-865) is reused.

**Settings entry.** NEW `components/ShortcutsRow.tsx`, mounted by one line in SettingsPanel.tsx.
- It shows "Dictate · Ctrl+Alt+Z" and "Live · Ctrl+Alt+Shift+Z", each with a chip: Working / Not working (another app may be using it) / Off (same as the dictation hotkey).
- Hint: "Change `shortcut` / `liveShortcut` in app-config.json, then restart."
- No rebind UI, because none exists for Ctrl+Alt+Z. The popup gets a second banner from `liveHotkeyBanner()` in state-signal.ts.
- Optional: one line in WelcomeScreen.tsx:77.

**Files touched (feeds §6)**
| Piece | Files | WP |
|---|---|---|
| Pure live logic | NEW `app/renderer/app/live/{live-config,rolling-chunker,stitch,live-session}.ts`, NEW `app/stt/wav-encode.js` + 4 tests | 8a |
| Hotkey, IPC, PCM path | `app/main/{main-simple,lifecycle,tray-manager}.js`, `app/preload/preload.js`, `app/stt/engine-manager.js` (`processPcm`, two handlers), `app/stt/adapters/remote-adapter.js` (filename/contentType options) + tests | 8b |
| Capture, popup, settings | `app/renderer/app/audio/AudioCapture.ts`, `CaptureApp.tsx` (mount hook, routing of `onCaptureReady`/`onCaptureLost`/`onCaptureStalled` while live, 2 guards), NEW `live/use-live-transcribe.ts`, `state-signal.ts`, `PopupApp.tsx`, NEW `components/{LiveTranscript,ShortcutsRow}.tsx`, `components/SettingsPanel.tsx` (1 mount line), `testkit/capture-app-harness.mjs` + tests | 8c |
| Hooks from earlier owners | WP5: `orchestrator.transcribe(pcm, rate, {words:true})` → `{text, words?, processingTime}`; the default call stays byte-identical (`returnTimestamps:false`). WP3: `processAudio` failures carry `code`; CPU loaders never throw | 5, 3 |

Open for the maintainer:
1. The shortcut: Ctrl+Alt+Shift+Z (recommended) or Ctrl+Alt+X.
2. Final text: stitched chunks (recommended: one path, fast stop) or one whole-recording pass at stop (batch-identical quality, slower on CPU).
3. Is it OK to show the popup without focus on live start?

## 4. Download and install flow

- **One at a time.** `model-installer.js` in main runs one active install; further requests show "Queued" and can be cancelled. Today's single-flight per variant (R model-store.js:181-194) becomes single-flight per `modelId/variant`, so the prefetch, Settings and GPU-init repair share one download.
- **Steps.**
  1. Preflight. The row must be installable. Free space comes from `fs.statfsSync(root)` (V: present in Node 22 here; Electron 43 ships Node 24, D) and must cover the missing bytes + 10% + 200 MB; otherwise refuse and name both numbers.
  2. Per file. Skip it if its size matches; otherwise run the existing downloader: `.part`, multi-connection/parts, stall guard, size check. Then the new sha256 check, then rename.
  3. Write the record atomically, after all files.
  4. Push `model:catalog-changed`.
- **Restart-safe, not byte-resumable.** Completed files survive quit and crash and are skipped next time. A half-written file restarts. Byte resume is not worth it: the largest single file is ~42 s on the mirror; revisit only on a user report.
- **Sources** (a Setting):
  - `mirror` (default): our GitHub release per model, tag `models-<storeKey>-<version>`, parts for files over 2 GB as today.
  - `custom`: a URL; the `MVP_MODEL_BASE` env var keeps working.
  - `huggingface`: off by default; upstream URLs pinned to `revision`.
  - **The silent runtime HF fallback is removed.** The `init-wiring` fallback and the wasm path both go through the store. `--no-model-store` remains a debug switch.
- **Integrity.** sha256 per file from the row. Checked after download and on Verify; not at launch.
- **Progress.** `model:install-progress {modelId, variant, file, loaded, total, pct}`, throttled by the existing `throttleProgress` (R model-store.js:146-158). It is **not** written to engine-state, which describes the selection; engine-state already treats a non-WebGPU `downloading` as stale (R engine-state.js:113-129). The GPU-init repair download keeps today's `applyDownloadProgress` path.
- **Remove / reclaim.**
  - Remove is explicit and confirmed, and shows the bytes freed. It is refused for the selected model ("switch first") and for the bundled model. It deletes only files in that record that no other record lists, then the record.
  - A "Reclaim space" panel lists orphan files (in the root, in no record, not an active `.part`) and the old IndexedDB hub cache (`navigator.storage.estimate()`). Both are offered, never deleted automatically.
- **On failure** (the existing never-delete rules, P7 and BRIDGE lessons 1-3):
  - (a) Only the `.part` is removed.
  - (b) Completed files of a partial install stay, shown as "Partly downloaded – Retry / Remove".
  - (c) The selection never changes.
  - (d) A load failure never deletes or re-downloads.
  - (e) Retries are bounded in the installer, not at its callers: 1 automatic retry per file on transport errors, then `failed` with a Retry button.
  - (f) Quit aborts and removes `.part` (R model-downloader.js:163-175).

## 5. Selection and state

- **`engine-state.js` does not change.** `modelId` is a registry id, the prefix still routes, and the validator enforces the prefix on every row. The P3/P4 suites (`c-engine-state`, `engine-state`, `capture-plan`, `engine-selection*`) need no edits; none of them is owned by a work package.
- **Sticky choice is unchanged.** There is one writer (`switchModel`, R engine-manager.js:667-730) and one door (`restore`, R :150-187). Install is a separate action: "Install and use" installs first and calls `engine:switch-model` only on success, so the current model keeps working until then. Selecting an already installed model is instant.
- **A saved id whose files are gone** stays selected. The catalog shows Missing/Damaged with Repair; nothing switches (C3).
- **Per-engine last used.** `lastUsedAt` in the install record, set on each successful load. The picker highlights the most recent installed model per engine. Remote keeps its own last model in its config. engine-state's shape does not change.
- **Seams to change:**
  - `local-model-manager.js:12-14,71-90`: look up the row; bundled path for `local-fast`, `cpu\<key>` for downloads.
  - `local-sidecar-adapter.js:97-118`: args built from `row.loader`, and transcribe with `options.model` (the frozen capture-plan id) instead of `this.activeModelId`. With several CPU models, today's code is RC-1 / P4.
  - `webgpu-bridge-adapter.js:215`: the guard becomes a registry check.
  - `model:ensure(variant, modelId)`: files come from the row (today `modelId` only labels progress, R main-simple.js:870-889).
  - Worker `init`: takes `{modelId, loader, urls, filenames, loaderOptions}` instead of the hard-coded v2 id (R inference-worker.ts:71,141).
  - `webgpu:model-ready/loaded/failed`: carry `modelId` (C5).
  - Prefetch: follows the selected row (R main-simple.js:940-969).
- **Migration (zero re-download):**
  - Ids `local-fast`, `webgpu-parakeet-0.6b` and the remote ids are unchanged, and the v2 row's store names are today's names.
  - On the first launch of the new version, `adoptLegacy()` writes a record (`adopted:true`, sha256 from the row) for every v2 variant that passes today's size check.
  - The legacy config files and the fp16 marker are read exactly as today.
  - Proof test: a fixture models dir of byte-sized files plus a v2 `engine-state.json`, launched with a fetch stub that fails the test if it is called.

## 6. Phases, machines, harness, work packages

| Phase | What | Where | Exit criterion |
|---|---|---|---|
| P0 probe (zero code, parallel with P1; extends TODO #25) | (a) Bundled 1.12.x exe and released v2.0.4 exe, transducer flags, on Fluid int8 and Redux int8 with 3 seam clips: loads? text? seconds? (b) Phonon and Whistle community Spaces in Chrome: do they load? GPU memory in Task Manager | Both Windows PCs | One CSV: model × exe × PC → loads / text / s per clip |
| P1 registry, records, migration, offline | WP1-WP3, then WP4-WP5 | Linux, `npm run gate` | Gate green. P3/P4 suites untouched. A grep test finds no model names in code outside the registry. The fixture launch makes zero fetches. ORT wasm is served locally |
| P2 installer + Settings | WP6 (+ WP2's installer) | Linux tests; Windows visual pass | Fault injection passes: cancel, disk full, sha mismatch, offline, kill mid-download, remove the active model (P7 proof). Windows: install Phonon on the 3090, quit, relaunch offline: it loads with no download (log) |
| P3 loaders on Windows | sherpa-transducer for Fluid and Redux on the XPS and the 3090; Phonon fp16 on both (1650 memory); Fluid fp32 on the 3090 | Windows | Each row ends `experimental` (installable) or `unavailable` with the logged reason |
| P4 harness | `FULL_SCAN_PLAN.md` § harness. CPU half on Linux with the v2.0.4 Linux sherpa; GPU half via `--replay` on Windows | Both | CSV with commit sha. `ready` flips; a default changes only by the rule below |
| P5 new runtimes, one per release | Cohere CPU (when sherpa tags PR 4481); Cohere GPU (Earshot port); Whistle; our own Fluid fp16; our own Phonon sherpa export | Build on Linux, verify on Windows | Each gets its own short plan |

**What runs where.** Linux can do: registry, records, installer, downloader, IPC, UI logic, args builders (fake-binary tests), and CPU-side harness text. Only the Windows PCs can do: WebGPU loads, VRAM, the exe, offline cold launch, AV/rename behaviour (lesson 4), and timings. The **3090 Ti** covers Fluid fp32 and Phonon fp16; the **XPS / GTX 1650** covers the slower-machine time-to-text, the 4 GB memory fit and CPU speed.

**Harness decision rule. There are two bars.**
1. `ready` (configurable, no chip): loads and transcribes the 48-sentence set on both PCs within the existing deadlines; the card then shows WER and time.
2. Changing a **default**: the fixed rule from `FULL_SCAN_PLAN.md:210`. WER must be better by more than the run-to-run spread, and time to text no worse on the XPS. Filler/clean modes stay off and are scored verbatim (D wiring plan). A default never changes in the same release as its wiring.

**Work packages.** Sonnet workers, one owner per file within a wave. A wave starts only after the previous one is merged. Wave 1: 3 workers. Wave 2: 4 (WP4-WP6, WP8a). Wave 3: 3 (WP8b, WP8c, WP7).

| # | Wave / worker | Owns (create or modify) | Delivers |
|---|---|---|---|
| WP1 | 1 / A | NEW `app/stt/model-registry.json`, `app/stt/model-registry.js`, `app/main/model-installs.js`; NEW `test/model-registry.test.js`, `test/model-installs.test.js` | All rows in §3b: the five × 2, the two controls and the `remote-server` group row. V sizes and sha256 (fill in non-LFS hashes, or `null` + unavailable). Status and UI text exactly as §3b. The `LOADERS` names table `{engine, runtime, reason}`, with the validator rule `runtime:false` ⇒ unavailable/retired. Pure `loadability(row, record)`. `installed.json` read/write; `adoptLegacy`; `launchCheck` |
| WP2 | 1 / B | `app/main/model-downloader.js` (per-call AbortSignal, post-download sha256), `app/main/model-store.js` (manifest from rows, store names, `decoderDataUrl`, prune scoped per model, `ensureModel(variant)` shim for v2), NEW `app/main/model-installer.js`; `test/model-downloader.test.js`, `test/model-store.test.js`, NEW `test/model-installer.test.js` | Queue, preflight, bounded retry, remove, verify. Codes against the row shape in §2 using a fixture row |
| WP3 | 1 / C | `app/stt/local-model-manager.js`, `app/stt/webgpu-model-manager.js`, `app/stt/adapters/local-sidecar-adapter.js`, `app/stt/adapters/webgpu-bridge-adapter.js`, `app/stt/engine-manager.js` (listModels from the catalog; delete unused `switchAdapter`, C5); `test/ih-sidecar-output.test.js`, `test/local-sidecar-bootstrap.test.js`, `test/webgpu-adapter.test.js`, `test/c-engine-manager.test.js`; NEW `app/stt/adapters/loaders/` (`index`, `unavailable`, `sherpa-process`, `sherpa-nemo-ctc`, `sherpa-transducer`, `sherpa-cohere`, `cactus`), NEW `test/cpu-loaders.test.js` | Args builder per loader (the CTC args stay byte-identical); `options.model` routing; registry guards. The §3b adapter contract: stubs never throw; `processAudio` failures carry `code`; `engine:switch-model` refuses non-selectable rows. **Hook for WP8b:** `_adapterForModel` and the `code` field |
| WP4 | 2 / A | `app/main/main-simple.js`, `app/preload/preload.js`; `test/ipc-contract.test.js`, `test/d-main-lifecycle.test.js` | `model:catalog/install/cancel/remove/verify`, `catalog-changed` push, ensure by modelId, launch check at boot, prefetch by row |
| WP5 | 2 / B | `app/renderer/app/CaptureApp.tsx`, `init-wiring.ts`, `webgpu/inference-worker.ts`, `webgpu/inference-orchestrator.ts`, `vite.config.ts`; `test/init-wiring.test.mjs`, `test/orchestrator.test.mjs`, `test/j-capture-app.test.mjs`; NEW `app/renderer/app/webgpu/loaders/` (`index`, `unavailable`, `parakeet-js`, `earshot`, `whistle-js`), NEW `test/webgpu-loaders.test.mjs` | Load spec in the worker, dispatched by `loader`; wasm through the store (same variant as today); no silent hub fallback; local ORT `wasmPaths`; modelId on ready/failed. Loader failures are reported as `kind:'unknown', phase:'loader'`, never as an fp16 strike. **Hook for WP8c:** `orchestrator.transcribe(pcm, rate, {words:true})` → `{text, words?, processingTime}`. The default call is byte-identical (`returnTimestamps:false`) |
| WP6 | 2 / C | `app/renderer/app/components/SettingsPanel.tsx`, NEW `components/ModelCard.tsx`; `test/l3-popup-settings.test.mjs` | Grouped picker, chips, progress, licence/requirements lines, Remove/Reclaim, source setting. Removes the literal quality/star tables and the 2 s `webgpu:model-status` poll (R :550-557) |
| WP8a | 2 / D | NEW only: `app/renderer/app/live/live-config.ts`, `live/rolling-chunker.ts`, `live/stitch.ts`, `live/live-session.ts`, `app/stt/wav-encode.js`; NEW `test/live-chunker.test.mjs`, `test/live-stitch.test.mjs`, `test/live-session.test.mjs`, `test/wav-encode.test.js` | The pure live modules and signatures in §3c, with every listed test case. Imports only `webgpu/chunk-plan.ts` (read-only). No dependency on any other WP |
| WP8b | 3 / A | `app/main/main-simple.js`, `app/main/lifecycle.js`, `app/main/tray-manager.js`, `app/preload/preload.js`, `app/stt/engine-manager.js` (`processPcm`, `live:transcribe-chunk`), `app/stt/adapters/remote-adapter.js` (filename/contentType options); `test/d-main-lifecycle.test.js` (new cases only), `test/l3-main-harness.js`, `test/ipc-contract.test.js`, `test/tray-manager.test.js`, NEW `test/live-hotkey.test.js`, `test/live-ipc.test.js` | Second shortcut through `registerShortcut`/`verifyHotkey`/receipt; `hotkey:get-live-status`; `live:update` → popup (`showInactive`); `live:transcribe-chunk` with WAV temp cleanup. `hotkey:get-status` shape and dictate log lines unchanged |
| WP8c | 3 / B | `app/renderer/app/audio/AudioCapture.ts`, `CaptureApp.tsx`, `state-signal.ts`, `PopupApp.tsx`, `components/SettingsPanel.tsx` (one mount line), optional `components/WelcomeScreen.tsx`; NEW `live/use-live-transcribe.ts`, `components/LiveTranscript.tsx`, `components/ShortcutsRow.tsx`; `testkit/capture-app-harness.mjs`, `test/audio-capture.test.mjs`, `test/f-state-signals.test.mjs`, `test/j-capture-app.test.mjs` (no edits to existing cases), `test/l3-popup-settings.test.mjs`, NEW `test/live-capture-app.test.mjs` | Live state machine, routing of the capture callbacks, the two batch guards, popup live view and banner, Shortcuts row, `resampleTo16k` extracted verbatim |
| WP7 | 3 / C | NEW `scripts/mirror-model.mjs`, `scripts/gen-notice.mjs`, `scripts/eval-models.mjs`, `package.json` scripts | One-row tooling, NOTICE from the registry, harness CSV |

**Files that change owner, only between waves:**
- `engine-manager.js`: WP3 → WP8b.
- `main-simple.js`, `preload.js`, and the `ipc-contract`/`d-main-lifecycle` tests: WP4 → WP8b.
- `CaptureApp.tsx` and `j-capture-app.test.mjs`: WP5 → WP8c.
- `SettingsPanel.tsx` and `l3-popup-settings.test.mjs`: WP6 → WP8c.

No file has two owners in one wave. WP8b and WP8c merge together: `ipc-contract.test.js` fails until both halves of each new channel exist (R test/ipc-contract.test.js:78-137).

**First package: WP1.** Every other package codes against its row shape, and its adoption test is the zero-re-download guarantee.

## 7. Open decisions (each with a recommendation)

| # | Decision | Recommendation |
|---|---|---|
| D1 | Show the non-runnable models (Cohere ×2, Whistle ×2, Redux-GPU, Phonon-CPU) or hide them? | **Show** them, collapsed under "Not available in this version", each naming the missing runtime. That is honest and keeps all five visible |
| D2 | If P0 shows the bundled 1.12.x cannot load transducers, upgrade the bundled sherpa to v2.0.4? And Cohere CPU: build from master or wait for a tag? | **Upgrade to v2.0.4**, but only after `local-fast` re-passes the harness on the new exe, in its own release. **Wait for a tagged sherpa** for Cohere |
| D3 | Users on the hub path (wasm fallback, `--no-model-store`): import their IndexedDB copy into the store, or accept one visible download? | **Accept one visible download**. An IndexedDB→disk import is M work for a rare case. Revisit if Windows logs show real users there |
| D4 | Download source default: our GitHub mirror only, with HF opt-in? | **Yes.** Mirror every model (CC-BY/Apache permit it); HF only by setting. Costs a mirror upload per model (WP7 script) |
| D5 | Fluid on WebGPU: offer fp32 (2.67 GB, 3090-class) as experimental now, or wait for our own fp16? | **fp32 experimental now**, with "≥ 8 GB GPU" advisory text. Convert to fp16 only if the harness shows Fluid beating v2 |

## Risks
| Risk | Handling |
|---|---|
| A store, prune or migration change deletes or re-downloads a working v2 model (BRIDGE lesson 1, the most expensive one) | Migration only adopts, never moves or rewrites. Prune is scoped per record. The zero-fetch fixture test gates WP1/WP2. Windows relaunch check before the release |
| Runtimes missing: only 3 of 5 have a plausible path, and none is verified in-app | Status is registry data; `unavailable` names the runtime; P0 probe before any loader work |
| Accuracy: Phonon 7.05 vs v2 6.93; Redux int8 13.86; v3 int8 defect #4509 touches the v3-derived int8 models (D landscape) | Harness before `ready`; mirror the exact files that were measured |
| GPU size and memory: 1.26-2.67 GB packages on a 4 GB 1650, and VRAM cannot be measured | Advisory `requires`. A load failure goes to `failed` on the chosen model, never to another model and never to a delete |
| Supply chain: one-person re-exports (Phonon ONNX, Cohere q4) | Pin the upstream revision and sha256, mirror the files, record `source`, ship NOTICE |
| sherpa 1.12 → 2.0.4 changes the `local-fast` output (the floor) | Harness `local-fast` on both exes; one pattern per release |
| Offline GPU start blocked by the CDN ORT wasm (A until tested) | WP5 local `wasmPaths`; offline acceptance check on Windows |
| Windows-only file behaviour (EPERM on rename/reopen, AV locks; lesson 4) | Installer single-flight, `.part` + rename, Windows fault checklist in P2 |
| RC-1 with several CPU models (the sidecar ignores `options.model`) | WP3 fix plus a test that switches the CPU model mid-recording |
