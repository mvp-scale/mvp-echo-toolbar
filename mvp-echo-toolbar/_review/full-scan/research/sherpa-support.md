# sherpa-onnx support research (2026-12-15)

Sources: GitHub API via `gh` (k2-fsa/sherpa-onnx releases, PR 4481/4418, issues 4492/4493/4520), local loader and registry files. Not verified: executable contents and CLI flags of the release archives (not downloaded).

## 1. Releases
- v2.0.4 published 2026-12-09T09:38:11Z (latest tag). v2.0.3 2026-11-22, v2.0.2 2026-11-19, v2.0.1 2026-10-26, v2.0.0 2026-10-23. v1.13.8 2026-09-10. Source: `gh api repos/k2-fsa/sherpa-onnx/releases`.
- Windows x64 archive for v2.0.4 (shared MD-Release, the likely replacement for our bundled v1.12.23 `sherpa-onnx-bin/`): `sherpa-onnx-v2.0.4-win-x64-shared-MD-Release.tar.bz2`, 28,718,737 B, sha256 `5a1ad01f99cc4ccb4dfd2078d55bd96a3b22b369e9c55d293202f5851919a84a` (GitHub digest field). Lighter variant `...-MD-Release-no-tts.tar.bz2`, 27,600,878 B.
- v1.12.23 comparison: `sherpa-onnx-v1.12.23-win-x64-shared-MD-Release.tar.bz2` 17,473,475 B.
- Whether `sherpa-onnx-offline.exe` inside v2.0.4 keeps `--encoder --decoder --joiner --tokens --model-type=nemo_transducer --nemo-ctc-model`: UNKNOWN (requires extracting the archive; not done). Note PR 4310 (in v2.0.4 notes) changed NeMo transducer metadata reading (decoder state width, TDT flag), so TDT-related behavior changed upstream.
- Release URL: https://github.com/k2-fsa/sherpa-onnx/releases/tag/v2.0.4 (date 2026-12-09).

## 2. Cohere Transcribe
- PR #4418 "Add export and runtime support for cohere-transcribe-2.0-nano" merged 2026-12-12T02:32:22Z, merge commit 6c0b71b (PR number 4481 in the question appears to be #4418; UNKNOWN whether 4481 is a separate PR).
- Tagged release containing it: UNKNOWN. v2.0.4 (2026-12-09) predates the merge, so it cannot contain it. Needs a release newer than v2.0.4 (matches our registry `sherpaMin: ">2.0.4"`).
- Model archives on asr-models release: `sherpa-onnx-cohere-transcribe-2.0-nano.tar.bz2` 643,198,551 B; `sherpa-onnx-cohere-transcribe-2.0-nano-int8.tar.bz2` 515,904,224 B. `sherpa-onnx-cohere-transcribe-14-lang-int8-2026-04-01.tar.bz2` 1,699,791,751 B (different model). No sha256 read; UNKNOWN whether published.
- CLI flags/config for offline run: UNKNOWN (not found in release metadata).
- Open issues: #4492 (use_itn/use_punct seem ignored; language=auto rejected), opened 2026-12-12, OPEN. #4493 (auto language; warn on unused v2 flags), opened 2026-12-12, OPEN. #4520 (native timestamps for Cohere 2.0 Nano), opened 2026-12-15, OPEN.

## 3. Parakeet Redux / TDT / Phonon on the asr-models release
- Redux int8: `sherpa-onnx-nemo-parakeet-tdt-0.6b-redux-int8.tar.bz2`, 327,703,955 B (matches the number in our registry). Published sha256 not confirmed in this pass (registry notes cite 6f76c0ff...).
- Other archives there: `sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8.tar.bz2` 482,440,461 B; `...-v3-int8.tar.bz2` 488,251,891 B; `...-ultra-int8.tar.bz2` 487,134,290 B; `sherpa-onnx-nemo-parakeet_tdt_transducer_110m-en-36000-int8.tar.bz2` 108,035,095 B; `sherpa-onnx-nemo-parakeet_tdt_ctc_110m-en-36000-int8.tar.bz2` 104,337,827 B; unified-en int8 (streaming/non-streaming) ~501 MB each.
- Fluid Speech Pro: no archive found in the asr-models listing (grep for fluid returned none): UNKNOWN/absent.
- Phonon 2.5: no sherpa archive found in the listing: absent.
- Download base: https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/<name>. Published per-file sha256: UNKNOWN.

## 4. Regressions 1.12.x to newest
- UNKNOWN for a full list (no release-by-release diff pulled). Relevant items seen: PR 4310 (NeMo transducer metadata: decoder state width and TDT flag read from metadata) in v2.0.4 notes, which could affect Parakeet TDT loading; the 110m CTC `--nemo-ctc-model` path is not mentioned in the v2.0.x notes read (only partial list read).

## App impact (loader code)
- `app/stt/adapters/loaders/sherpa-cohere.js` is a stub (1 line comment: runtime not in any released sherpa-onnx). Registry row `local-cohere-nano` is `status: unavailable`, `sherpaMin: ">2.0.4"`, `loaderOptions: {}`, no files listed. To enable: pick a tagged release >2.0.4, extract the int8 archive, record file names and flags, implement the loader, update `sherpaMin`, and add the Apache-2.0 licence/NOTICE (already in row).
- `local-parakeet-redux` (loader `sherpa-transducer`, modelType `nemo_transducer`): needs the 327.7 MB int8 archive mirrored, files listed (encoder/decoder/joiner/tokens), sha256 recorded, and `sherpaMin` set to a verified version (currently "1.12 (unverified)"). Existing loader flags `--encoder --decoder --joiner --tokens --model-type=nemo_transducer` match the transducer loader code, but the flags are unverified against v2.0.4.
- `local-phonon-2.5-en` (loader `sherpa-transducer`): no sherpa export exists; the row notes need our own export. Not feasible from current sources.
- Binary swap (any of the above): bundled exe replacement is the v2.0.4 MD-Release archive (28.7 MB vs bundled 17.5 MB for 1.12.23). Requires re-check of the `sherpa-process.js` flag set against v2.0.4 `--help`.
- `sherpa-nemo-ctc.js` (110m CTC via `--nemo-ctc-model --tokens`): regression status UNKNOWN; re-test on v2.0.4 before swap.
