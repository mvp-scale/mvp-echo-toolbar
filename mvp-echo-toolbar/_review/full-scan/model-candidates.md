# Model candidates — pasted by the maintainer (unverified)

_Saved 2026-12-15. Source: a pasted third-party summary; its author is not stated. **Nothing here was checked by us.** Sizes, dates, model names and "WebGPU" claims are the author's. Our own verified comparison is `../../FULL_SCAN_PLAN.md` § "Model refresh" (verdict: stay on `parakeet-tdt-0.6b-v2`; decide any change only with harness data). Treat this list as candidates for that harness, not as facts._

Things to check before trusting it: the paste says all five were released "within the last 90 days" but lists a "Dec 7" and a "Nov" date; none of these names appeared in our 2026-11-27 research; the WebGPU column is mostly "community implementations"; the ranking is "not independently executed browser benchmarks".

## Author's recommendation
Prioritize Cohere Transcribe 2 Nano, Fluid Speech Pro and Parakeet Redux. Keep current Parakeet as the control. Benchmark Cohere Nano and Fluid Speech Pro as intelligent-dictation replacements, and Redux and Whistle as CPU fallbacks. Parakeet Ultra excluded (Fluid Speech Pro builds on it; Ultra's verified browser package is much larger).

## Top five
| Rank | Model | Download size | Release | Primary advantage |
|---|---|---|---|---|
| 1 | Cohere Transcribe 2 Nano | ~290 MB Q4 | Dec 7 | Intelligent dictation |
| 2 | Fluid Speech Pro | 630M parameters | Nov | Enhanced Parakeet with cleanup |
| 3 | Parakeet Redux | 178 MB | Sep 22 | CPU efficiency |
| 4 | Phonon 2.5 English | 158 MB | Oct | Accuracy-to-size ratio |
| 5 | Cactus Whistle | 16.9 MB | Oct 2 | Ultra-lightweight inference |

Sizes depend on runtime and quantization.

## CPU and WebGPU compatibility
| Model | Native CPU | WASM CPU | WebGPU |
|---|---|---|---|
| Cohere Nano | Yes | Yes | Yes |
| Fluid Speech Pro | Yes | Unverified | Yes* |
| Parakeet Redux | Yes | Yes | Yes* |
| Phonon 2.5 | Yes | Unverified | Yes* |
| Cactus Whistle | Yes | Yes | Yes* |

\* Community browser implementations, not guaranteed official runtime support.

## Features
| Capability | Current Parakeet | Cohere Nano | Fluid Pro | Redux | Phonon | Whistle |
|---|---|---|---|---|---|---|
| Punctuation | Yes | Yes | Yes | Yes | Yes | Yes |
| Capitalization | Yes | Yes | Yes | Yes | Yes | Yes |
| Word timestamps | Yes | Yes | Yes | Yes | Yes | Yes |
| Filler removal mode | No | Yes | Yes | No | No | — |
| Repetition removal mode | No | Yes | Yes | No | No | — |
| Forced alignment | — | Yes | — | — | — | — |
| Keyword boosting | Runtime | No | — | — | — | Yes |
| Parakeet architecture | Yes | No | Yes (adds an architectural block; needs compatible runtime) | Yes | Yes | No |

A dash means unverified or unavailable.

## Published package footprint (formats differ; not runtime memory)
Cactus Whistle 16.9 MB · Phonon 2.5 English 157.6 MB · Parakeet Redux 178 MB · Cohere Nano Q4 290 MB · Parakeet Ultra Q4 WebGPU 675.6 MB · Original Parakeet v3 (uncompressed) 2.51 GB. Fluid Pro omitted: no verified browser package size.

## Suggested architecture (author)
Local audio capture, VAD, 16 kHz PCM → WebGPU: Cohere Nano (premium) · WASM CPU: Parakeet Redux (standard) · Lightweight: Whistle (low resource) → one transcription interface (partial text, final text, timestamps, correction).

## Source links
| Model | Weights | Implementation |
|---|---|---|
| Cohere Nano | https://huggingface.co/rjwittams/cohere-transcribe-2-nano-onnx-q4 | https://robert.wittams.com/posts/earshot/ |
| Fluid Speech Pro | https://huggingface.co/FluidVoice-Labs/fluid-speech-pro-onnx | https://huggingface.co/FluidVoice-Labs/fluid-speech-pro |
| Parakeet Redux | https://huggingface.co/moondream/parakeet-redux | https://github.com/fusor-rs/fusor-ai |
| Phonon 2.5 | https://huggingface.co/FermionResearch/Phonon-2.5-English | https://huggingface.co/spaces/mrfakename/phonon-2.5-english-webgpu |
| Whistle | https://huggingface.co/Cactus-Compute/whistle | https://github.com/Cactus-Compute/cactus |

## Author's acceptance targets (to benchmark against current Parakeet)
| Metric | Target |
|---|---|
| First visible partial transcript | ≤ 200 ms |
| Final text after speech ends | ≤ 300 ms |
| WebGPU real-time factor | ≤ 0.05 |
| WASM real-time factor | ≤ 0.15 |
| Word error rate | Better than existing Parakeet |
| Filler and repetition removal | Native preferred |
| Meaning preservation during correction | No semantic changes |
| Offline inference | 100% |
| Cloud dependency | Zero |

Note against our own rules: the plan's decision rule is fixed in advance (`FULL_SCAN_PLAN.md` § "The harness"): a model replaces the current one only if better on WER by more than the run-to-run spread and no worse on time to text on the slower machine. Filler/repetition "correction" modes change the words, so they also need the author's "no semantic changes" check, and the project's raw-audio rule still applies to the input.
