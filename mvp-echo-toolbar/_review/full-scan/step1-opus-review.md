# Step 1 Opus review: uncommitted tree vs d87463a

Reviewed 2026-12-15, read-only. Scope: model registry, install records, installer, downloader and store, model IPC and preload, CPU and WebGPU loaders, ORT wasm, Settings picker, live transcribe and the second shortcut. Spec: `model-integration-plan.md` §1, §3b, §3c and §4, plus the GOALS Step 1 standing rules.

**Bottom line: 2 MUST-FIX.** Both come from one gap. The experimental rows have no download source (`mirror: null`, and there is no Hugging Face source), and several of their files have `bytes: null`. The code treats both as if they were normal:
- Install pulls the **v2** model's files under the new model's names.
- Every GPU launch re-fetches the null-size files, even when they are already on disk.

The defaults, the v2 sizes (identical to HEAD's MANIFEST), batch dictation, live/batch mutual exclusion, the clipboard path and log hygiene all held up.

The evidence comes from two probes and 20 test files:
- `/tmp/opus-probe/probe1.js` and `probe2.js` call the shipped registry through `createModelIpc` with a fetch stub that counts calls. They are outside the repo.
- The 20 new and changed test files pass: 497/497.

---

## MUST-FIX

### M1. Experimental rows download the v2 model, from the v2 release
- **Where:** `app/main/model-store.js:115-121` (`baseFor`), used by `model-installer.js:208,218` and `model-store.js:278`. The data is in `app/stt/model-registry.json`: every experimental row has `mirror: null` and `upstream.revision: null`.
- **What happens:** `baseFor(row)` falls back to `DEFAULT_BASE`, which is the v2 tag `models-parakeet-tdt-0.6b-v2`. Probe output:
  - `baseFor(webgpu-phonon-2.5-en)` returns `…/releases/download/models-parakeet-tdt-0.6b-v2`.
  - `ensure('fp16','webgpu-phonon-2.5-en')` sends `HEAD …/models-parakeet-tdt-0.6b-v2/encoder-model.fp16.onnx`.
  - Installing `local-fluid-speech-pro` fetches `…/models-parakeet-tdt-0.6b-v2/encoder-model.int8.onnx`.
- **Failing scenarios:**
  - **Phonon fp32.** Install, or ensure when fp16 is condemned, downloads v2's `encoder-model.onnx.data.part0/1`. Their sum is 2,435,420,160 B, exactly Phonon's expected size, and `sha256` is null. So v2's weights are accepted and stored as `phonon25__encoder-model.onnx.data`. The null-size graph and decoder also come from v2. Only the vocab size mismatch stops it. If that is ever fixed, Phonon fp32 loads v2 weights with Phonon's vocab and produces garbage that nothing detects.
  - **Fluid CPU.** It downloads v2's 652 MB GPU int8 encoder as `cpu/fluidpro/encoder-model.int8.onnx`, then gets a 404 on the `.data` file. The result is a partial install of the wrong bytes.
  - **Fluid GPU with a working copy.** Install it from a custom `MVP_MODEL_BASE`, then launch without the env var. `_ensureModel` re-fetches the null-size `encoder-model.onnx` from the v2 tag and `renameSync`s it over Fluid's working graph (model-downloader.js:436). That overwrites a working model file.
  - **No install works.** No experimental install can succeed, so every GOALS Step 2 "install, select, dictate" Windows test fails.
  - **Custom mirrors collide.** `MVP_MODEL_BASE` is one flat base for all rows, so v2 and Phonon both resolve `${base}/vocab.txt` and `${base}/encoder-model.onnx.data.part0`.
- **Fix:**
  - `baseFor` must never fall back to `DEFAULT_BASE` for a non-legacy row.
  - A row with no source is not installable. `installer.prepare` and `model-ipc.ensure` should refuse it with a reason, for example "No download source for this model yet (mirror not published)".
  - Make `MVP_MODEL_BASE` per row, for example `${base}/${mirror.tag || storeKey}`.
  - Alternatively, implement the plan's Hugging Face source pinned to `upstream.revision`. Every revision is currently null, so they would need pinning first.

### M2. `bytes: null` files count as "wrong size" everywhere, so there is a network call on every relaunch with the files present
- **Where:**
  - `model-downloader.js:377` and `:470`: the download is skipped only `if (expectedBytes && …)`.
  - `model-store.js:318-338`: `_ensureModel` calls the downloader for every file.
  - `model-installer.js:168-170`: `sizeMatches` tests `size === null`.
  - `model-installs.js:115` (`launchCheck`) and `model-installer.js:431` (`verify`) compare against `null`.
- **Rows affected:**
  - `webgpu-fluid-speech-pro` fp32: the encoder graph and `decoder_joint-model.onnx`.
  - `webgpu-phonon-2.5-en` fp32: the graph and the decoder.
  - `local-fluid-speech-pro`: 3 files.
  - `local-parakeet-redux`: all 4 files.
- **Failing scenarios:**
  - **GPU.** Fluid GPU is installed and selected, and every file is on disk. On each launch the renderer's `model:ensure` re-downloads the null-size files. Probe 1, with every Fluid file planted, still fetched `encoder-model.onnx`. An offline launch therefore fails to load a model that is fully present. This breaks the standing rule "no re-download or network on relaunch when files are present".
  - **CPU.** Fluid CPU is installed and selected. After a relaunch, `launchCheck` marks it **Damaged**, and the card offers only Repair and Verify. Repair re-downloads the 3 null-size files every time, and Verify always reports `size` mismatches. Probe 2 output: `catalog state damaged actions ['repair','verify']`, `repair re-downloads 3 files`, `verify ok=false`. Transcription itself still works, because `isModelDownloaded` uses `size > 0`, so the UI contradicts the engine.
- **Fix, either one:**
  - **(a) Simplest and honest:** `installer.prepare` refuses a variant that has any `bytes: null` file, with the reason "exact file sizes not recorded yet". `mirror-model.mjs` fills them in.
  - **(b) Record real sizes:** after a successful download, write the real on-disk size into the install record. Then `ensure`, `isComplete`, `sizeMatches`, `launchCheck` and `verify` use the record's bytes when the row has none, and `downloadFile` skips when the record says the file is complete.

---

## SHOULD-FIX

| # | Where | Failing scenario | Suggested fix |
|---|---|---|---|
| S1 | `CaptureApp.tsx:171-217`; `model-ipc.js:612-614` | Fluid GPU publishes only fp32. On a shader-f16 GPU (the 3090, the plan's test machine for this row) the renderer asks `model:ensure('fp16', 'webgpu-fluid-speech-pro')`. It gets "unknown model variant: fp16" with code `model-unavailable` (probe 1, case 3), so the model never loads | Pick the variant from the row: if the row lacks the probed quant, use its default. Pass `loaderOptions.encoderQuant` through to the worker |
| S2 | `app/stt/adapters/loaders/webgpu-specs.js:30-34` plus the Phonon row's `loaderOptions.filenames` | The row-level `filenames.encoder = 'encoder-model.fp16.onnx'` also overrides the fp32 variant. parakeet.js derives the weights name as `filenames.encoder + '.data'`, so Phonon fp32 looks for `encoder-model.fp16.onnx.data` and cannot attach its weights | Remove the row-level `filenames`: the per-variant derived names are already right. Or make them per variant |
| S3 | `engine-manager.js:986-1005`; `init-wiring.ts:34-42`; `CaptureApp.tsx:291-300` | Switch GPU model A to B during a recording or live session. `releaseStaleModel` declines because the session is busy. `initOnEngineState` then calls `reportReady()`, which sends `{ready:true, modelId:A}`, and main applies it to B's state. After the session ends nothing re-checks, so later dictations run on A, labelled B, until the next switch or a restart. This breaks "the user's choice is final" | Main applies `ready` only when `readyId === state.modelId`. The renderer re-runs `releaseStaleModel` when it goes idle (live `onIdle`, end of batch processing) |
| S4 | `SettingsPanel.tsx:163,197,211` | The user clicks "Install and use" on A (a 1.26 GB download), then selects B by hand. When A finishes, `selectModel(A)` runs and overrides the later explicit choice | `selectModel` clears `useAfterInstallRef`, so any manual selection cancels pending install-and-use requests |
| S5 | `model-installer.js:383-406` (remove), `:427-437` (verify); `model-registry.js:122-145` (validator) | `remove` deletes every `record.files[].store` through `storePath`, without the `insideRoot` check that `launchCheck` uses. The validator accepts `..`, `/` and `\` in `name`, `storeKey` and `parts`. A corrupt or edited `installed.json` entry such as `"store":"../../Documents/x"` makes Remove delete a file outside the models root | Have the validator reject separators and `..` in names, keys and parts. `remove` and `verify` skip, and log, any store that fails `insideRoot` |
| S6 | `model-ipc.js:526-557` (`ensure`) vs `:661-664` (`prefetch`) | A selected non-legacy GPU model with **no install record** is fetched in full by `ensure` at every GPU init, from the M1 URL. `prefetch` refuses the same case ("not fetched behind the user's back"). The engine allows that selection because `webgpu-bridge-adapter.switchModel` does not gate on install state. The picker hides "use" on not-installed cards, but the IPC accepts it | `ensure`: for a non-legacy row with no record, answer `{success:false, code:'not-installed'}` without fetching. Repair stays limited to models that have a record |
| S7 | `test/model-ipc.test.js:589-604`, plus the fixtures at `:36-57` | The "webgpu group survives restart, a missing selected model is marked, not fetched" test never plants files and never calls `ensure()`, which is what the renderer calls on every GPU launch. No fixture has `bytes: null` or lacks a `mirror`. As a result M1, M2, S1 and S6 all pass the suite | Add tests over the shipped experimental rows with a counting fetch stub: `ensure()` and `install()` with nothing installed (expect a refusal and 0 fetches), and a relaunch with every file planted (expect 0 fetches) |
| S8 | `CaptureApp.tsx:213-217` | Batch behaviour change on machines without WebGPU: the wasm backend now goes through `model:ensure`, where HEAD used the hub path only for `webgpu-hybrid`. Users who already hold v2 fp32 in IndexedDB re-download 2.49 GB into the store on the first launch after the update, a one-time relaunch re-download | Note it in the release notes, or keep the hub-cache path for wasm until the store copy exists |

## NIT

- **N1.** `app/renderer/app/webgpu/loaders/parakeet-js.ts:18` has `DEBUG_HUB_ID = 'parakeet-tdt-0.6b-v2'`, a model name outside the registry. The no-names test misses it because it is not a registry literal. Eight allowlisted legacy literals also remain, in `test/fixtures/registry-literal-allowlist.json`.
- **N2.** `sherpa-transducer.js:14` hard-codes `--model-type=nemo_transducer` and ignores the row's `loaderOptions.modelType`.
- **N3.** The store layout has two implementations:
  - `model-registry.storeRelative` uses `path.join`, which gives `cpu\fluidpro\x` on Windows.
  - `model-store.storeName` uses `cpu/fluidpro/x`.

  They agree on disk today, but they are a drift risk. The validator's store-name collision check is case-sensitive, while the Windows file system is not.
- **N4.** In `lifecycle.js` `liveShortcutPlan`, `skip` is computed from the configured key, not the resolved one. Suppose `liveShortcut` is malformed and `shortcut` is set to Ctrl+Alt+Shift+Z. The live fallback then registers the dictation accelerator a second time.
- **N5.** Three installer races:
  - `install()` of a key that is being cancelled returns the cancelling promise, so the user's re-click resolves as "cancelled".
  - `verify()` writes back a record snapshot taken before hashing, which can bring back a record that was removed meanwhile.
  - `remove()` ignores model-ipc's `ensuring`.

  Separately, single-flight is per variant while v2 and Phonon variants share the decoder and vocab files. Two writers on one `.part` file give EPERM on Windows. Keying single-flight by `destPath` would fix it.
- **N6.** GOALS done-check 2 expects a "remote entry" row. The registry has none: plan §2 says remote is not a row, while §3b lists `remote-server`. Pick one before the checker runs.
- **N7.** Every `sha256` is null, v2 included, so the per-file integrity check does nothing until `mirror-model` runs. The validator allows that even for `ready` rows.
- **N8.** Remove deletes only the variant shown on the card. Other installed variants of the same model stay.
- **N9.** `model-ipc.watchLocalUse` monkey-patches `processAudio` and touches the *selected* id, not the model that the capture plan actually used.

## Checked and found sound (no finding)
- **Defaults unchanged.** `local-fast` is bundled and `webgpu-parakeet-0.6b` is `ready`. The v2 store names and bytes are identical to HEAD's MANIFEST, so there is no forced re-download for existing users. Adoption is stat-only.
- **Failure paths never delete finished files:**
  - Cancel, sha mismatch and transport failure remove only `.part` files.
  - The record is written last.
  - Prune is scoped to one row, spares fp16 and files listed in any other record, and is skipped while an install or ensure runs.
  - Remove is refused for the selected model and for the bundled model.
- **IPC inputs are validated:**
  - `model:*` channels: id length, registry id, own-property variant.
  - `live:transcribe-chunk`: ArrayBuffer or f32, 16 kHz, at most 610 s.
  - `live:update`: shape and size.
- **Live and batch never capture together.** Each side refuses the other's press; retry and deferred dispose treat live as busy. A late result is dropped by its generation number.
- **Stop path.** It uses the same verified `copy-to-clipboard` call with a deadline, and `store-transcription`.
- **No dictated text in logs.** Live, sidecar, `processPcm` and the worker log only counts and codes.
- **Hotkeys.** `hotkey:get-status` keeps its shape, and the dictate log lines are unchanged.
- **Not verified on Windows:** that ORT wasm loads from the asar.
