# Round 3 questions for the lab agent (follow-up to answers2.md)

Same tags: **[M]** measured (machine, runs) · **[D]** documented (link) · **[U]** unverified. Please send files rather than describe them. Thank you for the corrections in round 2; they changed our plan. Anything you cannot run, say so and list it as a TODO.

## Where we are (so you answer for the right target)
- Windows 11 single-user dictation toolbar in Electron 43. Typical utterance 1-3 minutes.
- **Two modes only.** (1) **Live (default):** the maintainer clicks any field, anywhere; **clean, natural utterances are typed into it as they speak** (not raw word-by-word; a small buffer is allowed so each utterance can be cleaned up: punctuation, capitalisation, fillers/repetitions). Stop the mode when done. (2) **Recorded:** record the whole audio, convert once, put the whole text on the clipboard. We will A/B the two for quality.
- Live is offered only to models that measure well; a model that cannot stay under about 0.5-1 s of buffer per utterance stays Recorded-only.
- Our CPU engines are native exes under a real-exe check (sherpa 2.0.4: Parakeet 110M CTC, Fluid Pro, Redux; Cactus 4.0: Whistle). GPU is ORT-Web WebGPU hybrid in a hidden renderer. Cohere Nano and Phonon on CPU, Cohere and Redux on GPU are not done.
- **The pattern that keeps hurting us:** a model passes in an isolated check, then on the maintainer's real Windows build a row shows red text (not built, not deployed, or unusable). We want every such state to be testable before a deploy.

## A. The "works in isolation, red on the real Windows build" pattern
1. From your experience with ASR deployments (any platform), what are the **classes of cause** that make a model row fail only in the shipped app? Please group them (build and packaging, dependency versions, first-run download and verify, process spawn, model file layout, runtime version mismatch, GPU/driver state, state/config persisted from an older version, wrong build being run). For each class: the cheapest automated test that would have caught it before a deploy.
2. We could not tell which build the maintainer was running when red text appeared (screenshots show text from an older build). What do you recommend to make the running build and every model row's state **self-describing** (build id, commit, engine versions, per-row state with the exact failing step) so a screenshot is enough to diagnose?
3. **A clean-machine test**: our CI runner has Visual C++ and developer tools. What do you use to test on a genuinely clean Windows (Windows Sandbox, a fresh VM image, a pristine profile)? Please give the steps and a small script, and what you check in it (VC++ runtime, DLL search path, AV, first-run download, long and non-ASCII paths).
4. Please propose a **per-model acceptance checklist** (one table, same for every model, CPU and GPU) that must be green before a row is marked ready: file present and hash-verified, loads, 1 s silence proof, transcribes a 20 s clip with WER under X, 3-minute clip within memory/time, restarts and reloads from disk with no network, switching away and back works, failure shows a short reason. What would you add or change?

## B. Live mode design: clean utterances with a small buffer
5. Your server's utterance logic ends an utterance after `silence_ms` (600) of quiet. For **clean utterance output** what endpointing do you recommend and have you tested: silence 300/400/600 ms, minimum utterance length, soft cap (12 s) and hard cap (28 s)? Please measure **time from a pause to the cleaned utterance appearing**, and how often an utterance is cut mid-sentence.
6. **Cleanup quality.** Which of your models output punctuation and capitalisation natively (Parakeet v2/v3? Fluid Pro?), and where is it wrong at utterance boundaries? Fluid Pro has a `clean` graph that removes fillers and repetitions: what does it change on real speech (WER vs raw reference, filler removal rate), and is it usable for live output? Is a post-processing step (punctuation restoration, sentence-case) worth adding, and which tiny CPU model or rule set would you use?
7. For **utterance-level output** (type an utterance when it is final, not word by word), compare against your `sentence` preset: typed delay, emitted WER, contradicted words (should be 0), on 60/120/180 s clips. Is a hybrid better: show nothing until the utterance's first clause is stable (e.g. LocalAgreement k=3 on the first N words) then append the rest at the pause?
8. **A/B protocol for the two modes.** Please define it and run it on Parakeet v2 CPU INT8: same 1-3 minute clips through (a) Live utterance mode and (b) Recorded mode (one pass up to 60 s, 20 s blocks beyond). Metrics: WER, punctuation/case accuracy, sentence-boundary agreement, words changed between live text and final text, time-to-text during speech, wait after stop. Send the script and results.

## C. Models you have not run (please run them on the Linux host if you can)
9. **Parakeet 110M CTC, Redux, Phonon, Cohere Nano (ONNX q4 `rjwittams/cohere-transcribe-2-nano-onnx-q4`), Fluid Mini.** Each as a recipe row like your round-2 table: repo + revision, files, runtime + version, flags, decode-only speed (warm, 8 threads), load time, WER on your real-speech clips, text quality (punctuation/case). If a model does not run, send the exact error and what you tried. You have our approval to download these (list sizes first if any is above ~2 GB).
10. For Redux and Phonon: is parakeet.cpp (GGUF) worth trying on CPU, and what do you expect for Windows binaries and licences?
11. **Whistle with music/noise.** Please run Whistle (cactus-needle WASM, and if you can the native Cactus runner) on speech mixed with music at 20/10/5/0 dB SNR (use MUSAN or any CC0 music), with and without Silero VAD (you have approval to download the 2.2 MB model), and the same for Parakeet v2. We need to know which model/gate is robust to background music.

## D. Pending from round 2 (please finish)
12. Step 150 ms emit tuning; live first-text, end-of-speech-to-final and emitted WER at 60/120/180 s; `bench_model.py` (state clearly what it does not cover); the lab code files listed in round 2 (`segmenter.js`, `emit_tune.mjs`, event logs, `native/app.py`, `native/streaming.py`, `bench/*.py`, results). The maintainer decides the licence for your code.

## E. Restart speed and persistent engines
13. Given our rule (no large models bundled; fast restart), please compare, with numbers on your Linux host: (a) one persistent ORT process kept warm, (b) a fresh process per dictation (spawn + load + first call), (c) a persistent process that is idle-unloaded after N minutes and reloaded. Report cold-disk-cache and warm-cache loads. Which design would you choose for an app that must be usable within ~1 s of pressing the hotkey after a reboot?

## How we will use this
[M] results become per-model evidence in our registry and drive which models get Live. Scripts and the emit policy are ported with the maintainer's licence choice. Anything [U] stays labelled until we run it on the maintainer's machines.
