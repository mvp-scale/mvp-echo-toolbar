# Round 2 questions for the lab agent (follow-up to answers1.md)

Thank you for round 1. Same tagging please: **[M]** measured (machine, runs), **[D]** documented (link), **[U]** unverified. Where something exists as a file or script, please attach the file (or tell the maintainer exactly which path to send) instead of describing it.

## What we decided (so you answer for the right target)
- Single-user toolbar; utterances of **1-3 minutes**. **Live transcription is the default**: words are typed into whatever field has focus while speaking, append-only, no paste. **Recorded mode** remains for long dictations: one pass up to ~60 s, beyond that ~20 s blocks cut at pauses.
- Live is offered **only for models that measure at or under ~0.5 s lag and are accurate enough**; others stay Recorded-only. No forcing.
- Windows 11 packaged Electron 43. No large models inside the installer; fast restart.
- Our state: CPU models pass a real-exe check under Wine (sherpa 2.0.4: Parakeet 110m CTC, Fluid Pro, Redux int8; Cactus 4.0: Whistle). GPU is ORT-Web WebGPU hybrid via parakeet.js (works on an RTX Ampere; Cohere and Redux GPU not working; Phonon/Fluid GPU unproven).

## 1. Working recipes (the most valuable thing you can send)
You said every model in the lab was tested. Please send ONE recipe table, one row per model that produced correct text: model; Hugging Face repo + revision; exact files (names, bytes); runtime + exact version; exact flags/session options; input format (16 kHz mono float32 PCM?); measured speed (decode-only RTFx, warm, batch-1) and load time separately; WER on which clips; and the script or code that runs it. Include the ones you only partly got working and say what fails.
Models we care about: Parakeet v2/v3 0.6B, Parakeet 110M CTC, Fluid Pro (and Fluid Mini), Redux, Phonon, Cohere Nano, Whistle. For Redux and Phonon say which runtime you used (parakeet.cpp GGUF? ORT?) and where the weights came from (URLs, licences).

## 2. Code we can reuse
2. Your **LocalAgreement / emit-policy implementation** and `bench/emit_tune.mjs` with its event logs (the tuning table in answers1 row 19). We want to port the policy into our stitcher; please send the files and the exact parameter semantics (k, hold-back, step).
3. Your **speech gate** (RMS threshold 0.012 and any other conditions) as code, plus the exact clips (silence, keyboard, room noise, loud noise) that produced zero words for Parakeet and four for Whistle.
4. Your model-server **API/protocol** (request/response, partials, finals, errors): we want to mirror it in a persistent Windows engine process.

## 3. Test audio
5. Do you have **1-3 minute** clips with reference transcripts (read or spontaneous), plus music-mixed versions? Sources and licences? If not, which public sets would you use for long-form (e.g. LibriSpeech/TED-LIUM/Earnings) and for music-over-speech (MUSAN or similar)?

## 4. Measurements we need for the new design (batch-1, warm process, single user)
6. For each working model, on 60 s, 120 s and 180 s dictations: (a) **first-text lag while speaking**, (b) **time from end of speech to final text** in live mode (incremental decode) and in Recorded mode (one pass / 20 s blocks), (c) word error rate of the emitted (append-only) text vs the final decode, (d) peak memory. Use the same preset names as your table and say the step size.
7. Which models can reach **<= 0.5 s median lag with acceptable WER and contradictions**, and with which settings? You only tested Parakeet v2 CPU at step 300 ms; please also try step 150 ms, and any **cache-aware streaming** model you can run (Nemotron streaming 0.6B via sherpa, NeMo cache-aware), and VAD-driven segmentation. We would rather qualify two models honestly than force six.
8. Recorded-mode block splitting: your window rule (<= 20 s, snapped to quiet gaps) lost 0/45 sentences. What exactly decides the cut (silence length, energy threshold, min/max block, overlap)? Send the function.

## 5. Why "it works in the lab but something blocks it in the Windows Electron app"
Every deploy we hit a different Windows-only blocker (examples we already hit: a native exe resolving external-data files relative to its working directory; gitignored engine files missing from the CI build; test paths with `\`; archive extraction; unsigned exes). Please answer from experience, not theory:
9. What are the **ten most common reasons** a model pipeline that works on Linux or in Chrome fails when packaged in Electron on Windows? For each: symptom, how to detect it in code, and the fix. Please include at least: missing Visual C++ runtime on clean machines (our sherpa/ORT/Cactus exes), DLL search path and `PATH` for spawned exes, antivirus quarantine of the first run of an unsigned exe, `asar` vs `asarUnpack` for `.node`, `.wasm` and `.onnx`, non-ASCII or long user paths, `%TEMP%` execution restrictions (portable exe), loopback server and Windows Firewall prompts, microphone sample-rate/format surprises (44.1/48 kHz devices, Bluetooth headset low-rate profile), GPU process crash or blocklist fallback to software, and Defender scanning large model files on first open.
10. Do you have a **pre-flight check** (a script/list the app runs at first launch or in a self-test) that catches these before the user sees a failure? If yes, send it; if no, what would you put in it?
11. On Windows, which of these needed a **different code path than Linux** in your experience (file locking and rename-over-existing, `fs.rm` of loaded files, path separators, child-process termination, console subsystems for spawned exes)?

## 6. Machines and next measurements
12. You have access to the XPS 15 7590 (GTX 1650, Chrome). Can you run on it, natively on Windows (not in Chrome): **ORT CPU INT8 persistent process decode-only speed and cold/warm load for Parakeet 0.6B INT8 and the 110M model; sherpa-onnx offline; Cactus Whistle exe** — and tell us the exact commands so we can repeat them on the maintainer's other PC (RTX)? If you can only supply a script, write it so it prints one JSON line per model.
13. Whistle: the lab ran `cactus-needle` WASM. Our app runs `cactus.exe 4.0.0` (about 0.5 RTF, 16.9 MB model, 0 WER on a clean 6.6 s clip). Have you measured Whistle on **music-over-speech** or any noisy speech, and which gate (Silero VAD or other) helped? If not tested, say so; we will measure.

## How we will use this
Rows tagged [M] on Windows become registry evidence. Scripts and the emit policy get ported (with credit and licence kept). Everything else stays labelled until we run it.
