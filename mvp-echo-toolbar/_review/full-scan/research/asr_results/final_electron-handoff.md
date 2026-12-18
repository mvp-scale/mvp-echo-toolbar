# Handoff: how the Electron dictation app should run the ASR models
Self-contained. Read this first, then `model-guide.md` (all scores) and `docs/answers6.md` (app architecture, engine recipes). Tags: **measured** = timed or scored in this lab; **inferred** = assumed from other models, not verified.

## What the app is
A local (no cloud) dictation app. Two modes with different algorithms:
- **Recorded mode:** the user records up to **10 minutes**, then gets the full transcript. Goal: accurate and fast. Uses chunking and batching.
- **Live mode:** words appear while the user speaks. Goal: first words fast, text accurate, nothing rewritten. **Never batch.**
Hardware: CPU (ONNX Runtime), CUDA GPU, and WebGPU (onnxruntime-web 1.30.0 in the renderer).

## Decision: one general chunking rule for recorded mode
**Chunk = 30 s, with 2 s of context on each side ("2-30-2"). Same rule for every model. Short audio is a single pass.**
- Why: NeMo's documented long-audio default is 30 s chunks with 2 s context (`ChunkingConfig(chunk_size=30.0, context_size=2.0)`). In this lab (Parakeet v2, 30 recordings of 30/90/180 s plus 300 s and 600 s) 2-30-2 stayed within the noise band of a single pass on CUDA and was 2.2x faster at 180 s. 20 s chunks were equal on accuracy and ~6% slower. [measured, Parakeet v2 only]
- Do NOT use 5 s context with 30 s chunks: 12.8% WER on CUDA, 15.3% on CPU, windows decoding to nothing. [measured]
- Single pass for short audio (about 90 s or less on GPU, about 120 s on CPU). From about 180 s, chunk. A single pass fails between 300 s and 593 s (ONNX shape error), so **always chunk above ~300 s**; max utterance is 10 min. [measured, v2]
- This was verified on Parakeet v2 only. Other models are assumed to behave the same [inferred]. Known model-specific limits are listed below; keep them as a config table, not code branches.

## Recorded mode: how to build it
1. Split the audio into 30 s chunks. Give each chunk 2 s of extra audio on each side (none at the very start/end). Fold a tail shorter than 0.16 s into the previous chunk.
2. Decode every window with a **fresh decoder state**.
3. Keep only the words whose timestamp midpoint falls inside the chunk's own 30 s. Context is read-only. Reference code: `bench/stitch.py` (`own_word`).
4. If the model returns no word timestamps, join windows by overlapping-text alignment (LCS). Expect about 2 points worse WER (Cohere measured).
5. If a window with speech returns no words, retry once with a shifted start or longer right context (seen with Parakeet v3 and Fluid Pro; not implemented yet).
6. Batch windows (batch 8) only where text is identical to batch 1: CUDA FP32 yes; WebGPU Parakeet v2, Redux, Phonon yes up to 8; WebGPU Fluid Mini and Cohere no (their exports have batch fixed at 1); CPU INT8 no, use batch 1 (same window gave different text in a mixed batch). [measured] Reference: `bench/batched_tdt.py`, equality check `bench/chunk_equiv.py`.

## Live mode: how to build it
- **Models with native streaming** (Nemotron 0.6B, 560 ms chunks): feed 560 ms of audio per step, keep the model's cache between steps, text is append-only. Measured on WebGPU: emitted WER 2.3%, 31% busy, first text about 1 s after speech onset, punctuation from the model, 0 words on non-speech. Needs a VAD to decide when a sentence ends (no end-of-utterance token). VRAM unknown. Code: `web/gputest/engines/nemotron-worker.js`.
- **All other (offline) models:** one open buffer; every 300 ms re-decode the whole buffer; show words only after 4 consecutive decodes agree ("balanced" emit); commit and restart the buffer after a pause (600 ms quiet), at a soft cap of 12 s (cut at the last quiet gap), hard cap 28 s. No batching, no context windows. Rules are in `native/streaming.py` and `bench/live_sim.py`.
- Pause/speech detection: use **Silero VAD** (2.2 MB). The current RMS threshold (0.012 per 100 ms) is a lab default: quiet speech never opens it and loud noise leaks through. Silero in the live path is **not yet tested**.
- Always gate Cohere and Whistle (they hallucinate on silence; Whistle still leaks 2 words on loud noise through the RMS gate).
- Whether a model keeps up depends on decode time for a buffer up to 12 s; measured decode ms (1 s / 12 s): Parakeet v2 WebGPU 59/93, Redux 56/265, Fluid Mini 68/355, Whistle 135/577, Phonon 180/944, Cohere 364/2082 (cannot keep up).

## Per-model notes
| Model | Recorded | Live | Notes |
|---|---|---|---|
| Parakeet v2 | 2-30-2 [measured] | buffered loop | top pick on CPU; WebGPU hybrid needs about 3.1 GB VRAM |
| Phonon 2.5 | 2-30-2 [inferred] | buffered loop | WebGPU batch 8 works; WASM decoder is the slow part |
| Parakeet v3, Fluid Pro | 2-30-2 + empty-window retry [inferred] | buffered loop | older runs needed more context with the old stitcher |
| Redux, Fluid Mini | 2-30-2 with text merge [inferred] | buffered loop | no word timestamps; Redux WebGPU can batch |
| Parakeet 110M | 2-30-2 [inferred] | buffered loop | lowest accuracy, fastest |
| Cohere | windows must be < 35 s (2-30-2 = 34 s, borderline) | gate + buffered loop | text merge; cannot keep up on WebGPU |
| Whistle | not recommended | not recommended | 8.7% recorded WER, hallucinates |
| Nemotron 0.6B | single streaming pass | native streaming | recorded mode untested |

## What is NOT verified (be honest in the UI and tests)
- 2-30-2 on any model except Parakeet v2; 1 s context with long chunks; Silero in the live path; Nemotron recorded mode and VRAM; WebGPU recorded times were timed with a 30 s window (5-20-5), not 2-30-2; no Electron/Windows-native runs.

## Where things are
Scores: `docs/model-stats.json` (source for `model-guide.md` and the picker). Chunk matrix data: `results/chunk-matrix/`. Live sims: `results/live-sim/`, `docs/live-sim-results.md`. WebGPU measurements: `results/webgpu*`. Picker mock: `docs/final/picker-generated.html`.
