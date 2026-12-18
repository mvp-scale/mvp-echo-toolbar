# Streaming ASR for dictation (research, 2026-12-16)

**Bottom line:** Cactus offers a real live API (`cactus.stream`) but its pass-and-agree design is a Python API, and our Node path to it is unverified. sherpa-onnx has true streaming English transducers (Nemotron 0.6B int8, 2026-06-11 archive) that can run on CPU. The cheapest path to "feels live" is probably sherpa's Nemotron streaming model, not more chunking of the current offline Whistle calls. Nothing below was timed on our hardware.

## 1. Cactus 4.0 / Whistle
- Live API exists: `cactus.stream(chunks, language, keywords, weights)`, 16 kHz mono float chunks of about 1 s; yields `text`, `words`, `pending`, `received`, `pass_ms` per chunk. "Every chunk re-transcribes the last seconds and commits what two passes agree on." (https://github.com/cactus-compute/cactus/blob/main/llms.txt, Core API)
- CLI: `cactus whistle playground` with `/stream` for live mode (mic needs `[mic]` extra). No `--stream` flag on `cactus.exe` documented. Our bundled `cactus.exe --model whistle.cact --audio` path has no stream mode in the docs we read. (llms.txt, CLI summary)
- Native C ABI exists: `cactus_stream_transcribe_process` / `cactus_stream_transcribe_stop` in `libcactus` (ctypes-bound in Python). (https://github.com/cactus-compute/cactus/blob/main/cactus/agent/runtime.py)
- Node: UNKNOWN. Docs found are Python, Kotlin, React Native. A Node call would need either (a) a persistent sidecar process wrapping `cactus.stream` in Python, or (b) `libcactus` via an FFI addon. Not verified; no Windows Node binding found.
- ttft_ms / decode_tps profile: UNKNOWN (no numbers in docs read). Measure with `cactus whistle compare`.
- Architecture: UNKNOWN whether Whistle is a streaming transducer. Docs say the streaming path is re-transcription (pass-based), so it is not a native streaming decoder. Shares the engine with Needle; "Whistle, Whisper tiny/base, Moonshine tiny v2" compared (llms.txt).

## 2. sherpa-onnx streaming
- English streaming models (Context7 + landscape doc):
  - `sherpa-onnx-nemotron-speech-streaming-en-0.6b` variants 80/160/560/1120 ms int8 (c-api/docs/online-asr.dox). Archive `...-1120ms-int8-2026-06-11.tar.bz2` (nodejs-addon-examples/README.md). ~464 MB per landscape doc.
  - Zipformer streaming: bilingual zh-en 2023-02-20 archive (wasm/asr/assets/README.md). English-only zipformer: UNKNOWN (not checked).
  - Parakeet-based streaming: UNKNOWN in sherpa docs read.
- WER for streaming Nemotron 0.6B: landscape doc shows 7.47 (model card, "NF" for sherpa int8). (_review/full-scan/model-landscape-2026-12.md row 36). Treat as model-card WER, not measured by us.
- Windows exe: `sherpa-onnx.exe` online vs offline: UNKNOWN (not checked).
- Node addon: `sherpa-onnx-node` examples exist (`test_asr_streaming_nemotron.js`, nodejs-addon-examples). Works in Electron on Windows: UNKNOWN, needs a probe (native module rebuild for Electron 28/43 ABI).
- Endpointing defaults (python-api-examples, from_transducer docs): `rule1_min_trailing_silence` 2.4 s, `rule2_min_trailing_silence` 1.2 s, `rule3_min_utterance_length` 300 s (disabled). Dictation value: UNKNOWN best practice; these are the upstream example values, lower rule2 (e.g. 0.6-0.8) is a tuning guess, not sourced.
- Nemotron config: `decoding_method = "greedy_search"`, `num_threads = 1`, `provider = cpu` (online-asr.dox).

## 3. VAD and partial stability
- Silero VAD (sherpa-onnx, python binding defaults): threshold 0.5, min_silence_duration 0.5 s, min_speech_duration 0.25 s, window_size 512, max_speech_duration 20 s (silero-vad-model-config.cc). Silero v5 requires window_size 512 at 16 kHz (silero-vad-model.cc).
- Example tuned values in sherpa dotnet sample: threshold 0.3, min_silence 0.5, min_speech 0.25, max_speech 5.0 (dotnet-examples). Not a dictation recommendation.
- ten-vad: UNKNOWN (no docs fetched for sherpa integration).
- Pipeline "VAD segments → offline model → re-decode growing segment" vs true streaming: segment re-decode costs O(n) per partial and gives unstable prefixes; true streaming transducers emit prefix-stable partials. (Standard reasoning, not sourced.)
- Prefix stability: Cactus `stream` commits words two passes agree on (local-agreement style, llms.txt). Hold-back of last N words: UNKNOWN as a sourced number; our code uses `holdbackS` 0.3 s.

## 4. Latency targets
- Published targets: UNKNOWN (no source fetched in this pass). Do not treat any number here as sourced.
- Measure: t(first partial) = time from speech onset (VAD or key press) to first non-empty partial; t(final) = time from last speech frame to final text. Log both per session in the live path.

## 5. Our code today (app/renderer/app/live/*.ts, _review/full-scan/model-integration-plan.md §3c)

| Aspect | Today | Best practice / alternative |
|---|---|---|
| Strategy | Rolling chunks of 16 kHz PCM, one in flight, stitched (rolling-chunker.ts, stitch.ts) | True streaming decoder, or Cactus-style re-transcribe + agree |
| Timestamps mode (GPU) | chunkS 3 s, overlap 1.0 s, holdback 0.3 s, snap 0.8 s, max 20 s (live-config.ts:38) | Prefix-stable streaming needs no overlap |
| Text mode (CPU/remote) | chunkS 8 s (sidecar) / 6 s, overlap 0, snap 1.5 s, max 20 s (live-config.ts:41,44) | 1 s pass cadence with agreement |
| None mode | One call at stop, whole recording (live-config.ts:48) | Batch fallback |
| CPU sidecar | One sherpa process per call, model reloaded each chunk (§3c, local-sidecar-adapter.js:97-181) | Persistent process; loaded model |
| Whistle CPU | One `cactus.exe` per dictation (registry) | Persistent sidecar with `cactus.stream` if Node path works |
| Partials | Shown only after each chunk returns (seconds of lag) | Partial every 0.2-1 s |
| Endpoint | Manual stop key; auto-stop 590 s | Silero VAD or streaming endpoint rules |

live-ipc.js (261 lines) read only by grep, not in detail.

## Models in app/stt/model-registry.json that could stream
- None flagged streaming. `local-whistle` (cactus, CPU, one process per dictation, line ~753-812). Registry has no streaming field.
- Not in registry: `nemotron-speech-streaming-en-0.6b` (sherpa int8, streaming yes; _review/full-scan/model-landscape-2026-12.md:63). Candidate to add as an engine.

## Open items
1. Probe: sherpa-onnx-node loaded in Electron on Windows (ABI, load time).
2. Probe: Whistle `cactus.stream` latency via Python on the same clip; compare to `cactus.exe` ttft_ms.
3. Probe: Nemotron streaming int8 on CPU, first partial and final lag.
