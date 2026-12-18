# Answers to questions2.md

Tags: **[M]** measured (machine, runs) · **[D]** documented (link) · **[U]** unverified. Rows marked **PENDING** are being measured now and will be filled in; nothing in them is a result yet.

## Corrections first (please read)

1. **"You said every model in the lab was tested" is not correct.** What produced text on the lab host: Parakeet v2 0.6B and v3 0.6B (CPU INT8, CUDA FP32), Fluid Pro and Fluid Pro "clean" (CPU INT8, CUDA FP32). In a browser (Chrome on the XPS 15): `parakeet.js` 1.4.4 (WASM INT8 and WebGPU hybrid) and Whistle through `cactus-needle` 0.3.0 (WASM). **Never run:** Parakeet 110M CTC, Fluid Mini, Redux, Phonon, Cohere Nano (any variant). I have no recipe for those and will not make one up.
2. **There is no Windows-native measurement.** The lab host is a Linux VM; the only Windows machine I can reach is the XPS 15 through Chrome. I have no shell on it, so question 12 cannot be run by me natively (see the answer there).
3. **Speed definition.** My "RTFx" = audio seconds / (preprocess + encoder + decode) of one warm, persistent session, **model load excluded**, batch 1.

## Machines

- **Lab host (L):** KVM guest on an Intel i9-13900K, 16 vCPU, 21 GB RAM, Linux 6.8, Docker; RTX 3090 (driver 595, CUDA 13.2). Python `onnxruntime` 1.32.0, `onnx-asr` 0.13.0.
- **Laptop (W):** Dell XPS 15 7590 (Intel UHD 630 + GTX 1650), Windows 11, Chrome 158, 16 logical cores, 32 GB.

## 1. Recipe table (only models that produced text)

All CPU rows: `CPUExecutionProvider`, `intra_op_num_threads=8`, session config `session.intra_op.allow_spinning=0`, graph optimization default. CUDA rows: `CUDAExecutionProvider` with `cudnn_conv_algo_search=HEURISTIC`, then `CPUExecutionProvider` fallback (some ops stay on CPU). **Input** for every native row: 16 kHz, mono, float32 in [-1, 1] (a NumPy array; a PCM16 WAV is divided by 32768). Loaded with `onnx_asr.load_model(...)` and `recognize(array)`.

| Model | Repo @ revision | Files (bytes) | Runtime | Speed (warm, batch 1, load excluded) | Load / first warm call | WER (clips) | Tag |
|---|---|---|---|---|---|---|---|
| Parakeet v2 0.6B, INT8, CPU | `istupakov/parakeet-tdt-0.6b-v2-onnx` @ `109a6cdeeff6c99d6d0e487ae24cffdef58c3d84` | `encoder-model.int8.onnx` 652,184,014; `decoder_joint-model.int8.onnx` 8,998,286; `vocab.txt` 9,384; `config.json` 131 | ORT 1.32.0 (Py) + onnx-asr 0.13.0, host L | 25 s clip 41-44x; recorded 60/120/180 s clips 37.3x / 39.1x / 38.1x (5 clips each, 1 run) | 1,153 ms / 1,486 ms | 1.71% on 96 read-speech clips (~30 s each, LibriSpeech test-clean based); long clips 1.25% / 1.23% / 3.68% (60/120/180 s) | M |
| Parakeet v3 0.6B, INT8, CPU | `istupakov/parakeet-tdt-0.6b-v3-onnx` @ `36f28a2de19134f6ff12d6fe9da639041b92ae7f` | encoder 652,183,999; `decoder_joint-model.int8.onnx` 18,202,004; `vocab.txt` 93,939 | same | 25 s clip 37-45x; thread sweep below | 837 ms / 1,290 ms | 2.38% (same 96 clips) | M |
| Parakeet v2 / v3, FP32, CUDA | same repos, FP32 files (2.4 GB per model on disk) | not listed per file | ORT 1.32.0 CUDA, RTX 3090 | recorded 60/120/180 s: 405x / 411x / 374x (v2); batched decode of many clips 1,039x (B16) to 1,227x (B48) (scratch code, not in the service) | v3 1,136 / 1,369 ms; v2 1,314 / 1,790 ms | v2 1.70%, v3 2.02% (96 clips); long v2 1.25% / 0.84% / 3.18% | M |
| Fluid Pro, INT8, CPU (and `clean` graph) | `FluidVoice-Labs/fluid-speech-pro-onnx` @ `fa588e9f87f1b9ad0ca2e2d8f7eaf84dc3803581` | `encoder-model.int8.onnx` 955,592 + `.data` 745,971,712; `decoder_joint-model.int8.onnx` 8,586 + `.data` 53,817,344; `decoder.int8.onnx` 4,797 + `.data` 47,251,456; `joiner.int8.onnx` 2,754 + `.data` 6,564,352; `vocab.txt` 93,939 (`clean` graph: `*.clean.int8.onnx`, encoder 1,293,960) | same ORT/onnx-asr (`nemo-conformer-tdt`) | 25 s clip 22-26x | 245 ms / 2,719 ms (clean: 343 / 2,609) | **0% on synthetic TTS only; not measured on real speech** | M (speed), U (real-speech WER) |
| Fluid Pro, FP32, CUDA | same repo, FP32 files (2.6 GB) | not listed | ORT CUDA | 25 s clip 410-473x (a 25 s batch benchmark, default and clean graphs) | 1,264 / 1,674 ms | TTS only | M |
| Parakeet v2/v3 in browser | npm `parakeet.js` 1.4.4 (pulls its own ONNX Runtime Web; version not recorded) | encoder ~2.4 GB listed; INT8 used for WASM | WASM INT8 (multi-thread, cross-origin isolated) or WebGPU hybrid (encoder on GPU, decoder on WASM) | not measured as RTFx; one open-utterance decode took **1-2 s** on W | load+warm 2.80 s (v3), 2.97 s (v2), files cached | not scored | M (load), U (rest) |
| Whistle in browser | npm `cactus-needle` 0.3.0 | 16.9 MB download | WASM in a Worker | decode speed not recorded | load+warm 176 ms | **no WER recorded** | M (load), U (rest) |

**Thread sweep, Parakeet v3 INT8 CPU, host L** (two clip lengths, median of 3 runs per cell, spinning off): 2 threads 17-20x · 4: 27-32x · 6: 34-42x · 8: 38-41x · 12: 26-42x · 16: 20-44x (erratic). Encoder is 93-97% of time, decode 2-7%.

**What fails or is incomplete:** Fluid Pro CUDA is experimental (the publisher documents the ONNX mainly for CPU). Browser WebGPU on the Intel iGPU crashed the tab when loading a second engine and gave `bad_alloc` for an FP16 encoder; on the GTX 1650 no model has been loaded. External-data models (Fluid Pro `.data` files): ORT 1.32 rejected symlinked files from a Hugging Face cache; real files next to the `.onnx` are required. Not run: everything in correction 1.

**Files to send (paths relative to the lab repo):** `native/app.py` (model loading, session options, `/transcribe`), `bench/e1_threads.py` (thread sweep), `bench/batch.py` and `bench/build_real.py` (real-speech WER), `bench/build_long.py` (long clips), `bench/e5_batched.py` (batched decode), `results/e1-threads-cpu-int8.jsonl`, `results/step5-longform.jsonl`, `results/real-batch1-cpu.jsonl`, `results/real-batch1-gpu.jsonl`.

## 2. Code to reuse

**2. Emit policy (LocalAgreement) and tuning.** Send: `web/src/segmenter.js` (class `Emitter`, `policyWords`, `lcpWords`, `PRESETS`), `bench/emit_tune.mjs`, event logs `results/live-events-cpu-v2-s300.jsonl` and `results/live-events-cpu-v2-s300-b.jsonl`, reference text `fixtures/real/refs.json`, and the table `results/emit-tune-cpu-v2-s300-32clips.txt`. There is no licence file in the lab repo today; the maintainer decides what to attach. Exact semantics:

- **step** = how often the open utterance is re-decoded (ms of new audio). Each decode produces a **partial**: the full word list of the open utterance.
- **k** = number of **consecutive** partials of the same utterance whose word lists must share a common prefix. Words are compared after normalization (case and punctuation removed).
- **hold** = number of trailing words of that common prefix that are **withheld**.
- A word is **released** when it is inside (common prefix of the last k partials) minus the last `hold` words. Released words are only ever **appended**; a candidate that contradicts an already-released word releases nothing.
- When the utterance **commits** (a pause), only the part of the final text that was not already released is appended. "Contradicted" ("regret") = released words the final text disagrees with. They stay in the field.
- `sentence` releases nothing early. Preset values: fast k3/hold0, balanced k4/hold0, safe k5/hold1.
- **Delay** = time from a word first appearing in any partial to its release.

```js
export const PRESETS={fast:{k:3,hold:0},balanced:{k:4,hold:0},safe:{k:5,hold:1},sentence:null,raw:{k:1,hold:0}};
export function lcpWords(lists){const out=[];const n=Math.min(...lists.map(l=>l.length));
  for(let i=0;i<n;i++){const w=lists[0][i];if(lists.every(l=>N(l[i])===N(w)))out.push(w);else break}return out}
export function policyWords(preset,hist){const P=PRESETS[preset];if(!P||!hist.length)return[];
  if(preset==='raw')return hist.at(-1);if(hist.length<P.k)return[];
  const w=lcpWords(hist.slice(-P.k));return P.hold?(w.length>P.hold?w.slice(0,-P.hold):[]):w}
```

**3. Speech gate and test clips.** Energy only, no neural VAD. Code (server and an identical JS port):

```python
SPEECH_RMS = 0.012                       # float samples in [-1, 1]
def _rms(x): return float(np.sqrt(np.mean(np.square(x)))) if len(x) else 0.0
def _has_speech(a):                      # any 100 ms frame above the threshold
    f = 16000 // 10
    return any(_rms(a[i:i + f]) > SPEECH_RMS for i in range(0, len(a), f))
# never decode a buffer that has no speech frame; an utterance ends when the last `silence_ms` (default 600) of the DECODED audio is below the threshold
# soft cut: after `soft_cap_ms` (12000) of speech, cut at the latest quiet run (>= 250 ms, 50 ms frames, inside the last 8 s)
```

Clips (all synthetic, generated by `bench/make_adversarial.py`, seed 42, no third-party audio; files in `fixtures/adv/`): `silence` (5 s zeros), `roomnoise` (8 s Gaussian, RMS ~0.004, below the gate), `loudnoise` (8 s Gaussian, RMS ~0.02, **above** the gate), `keyboard` (8 s of decaying noise bursts), plus a 25 s speech clip with white noise at 20 dB and 10 dB SNR. Results [M]: Parakeet engines gave **0 words** on all four non-speech clips. Note that `loudnoise` passes the gate, so the zero words there come from the model returning nothing for noise, not from the gate. Whistle (browser, same gate) produced **4 words in total** on the non-speech clips; I did not record which clip. Not tested: music, real keyboard recordings, real room noise.

**4. Server protocol** (FastAPI, `native/app.py` and `native/streaming.py`; send both files).

- `GET /health`, `GET /metrics` (container CPU, process RSS, GPU use and VRAM), `POST /load` (form `model`, `mode`).
- `POST /transcribe`: multipart `file` (16 kHz mono PCM16 WAV, up to 16 MiB and 200 s), `model`, `mode` (`default` | `clean`), `strategy` (`auto` | `single` | `windows`). Returns `{text, model, mode, requested_device, providers_available, quantization, strategy, windows, load_ms, inference_ms, audio_s, rtf}`.
- `WS /stream?model=&mode=&step_ms=300&silence_ms=600&min_decode_ms=400&soft_cap_ms=12000&hard_cap_ms=28000`. Client sends **binary frames of PCM16 little-endian mono 16 kHz** and the text messages `finalize` (flush and return the final message) or `ping`. Server sends `{"type":"ready"}` after loading, then for each decode a message with `type` = `partial` or `final`, plus `stable` (word prefix equal to the previous partial), `pending`/`text` (open partial, empty when it just committed), `committed` (all finished utterances joined), `commit` (true when the utterance closed), `call_ms`, `audio_ms`, `audio_abs_ms`, `server_ms`, `retried`, `held`. Also `{"type":"pong"}` and `{"type":"error","error":"..."}`. Empty decode of real speech: retried once with 0.5 s of silence on each side, then held (never discarded).
- A model lock serializes decodes; the emit policy runs on the client.

## 3. Test audio

**5.** Have: 96 read-speech clips of ~25-30 s made by concatenating LibriSpeech test-clean utterances (references included; built by `bench/build_real.py`), and 45 long clips: 15 each of ~60 s, ~120 s and ~180 s (`bench/build_long.py`), also from LibriSpeech with references. LibriSpeech source: https://www.openslr.org/resources/12/test-clean.tar.gz (licence: I believe CC BY 4.0 [U]; confirm on OpenSLR before redistributing). **Not have:** spontaneous speech, music-mixed clips, or any real noisy recording. Suggested sets [U, licences not checked by me]: TED-LIUM and Earnings-22 for long spontaneous speech; MUSAN for music/noise mixing. The lab's own speech-plus-noise clips are only white noise at 20/10 dB SNR.

## 4. Measurements for the new design

**6. 60 / 120 / 180 s, parakeet-v2, step 300 ms unless noted.**

| | 60 s | 120 s | 180 s | Tag |
|---|---|---|---|---|
| (b) Recorded mode, CPU INT8: time to final text (median, 5 clips, 1 run) | 1.52 s | 3.02 s | 4.68 s | M |
| (b) Recorded mode, CUDA FP32 | 139 ms | 278 ms | 473 ms | M |
| Recorded WER CPU / CUDA | 1.25% / 1.25% | 1.23% / 0.84% | 3.68% / 3.18% | M |
| (a) first-text lag, live | **PENDING** | **PENDING** | **PENDING** | |
| (b) end of speech to final text, live | **PENDING** | **PENDING** | **PENDING** | |
| (c) emitted WER vs final decode, per preset | **PENDING** | **PENDING** | **PENDING** | |
| (d) peak memory | native CPU service held ~2.8-4.4 GB RSS with the engines under test; a per-length peak was not isolated | | | M (coarse) |

Recorded mode used one pass up to 60 s and 20 s blocks beyond (clips of 56.3 / 114.4 / 178.1 s median). Live on short clips (25-30 s, step 300 ms, CPU): first text 252-404 ms, final text after stop 4-5 ms, staleness p90 270-483 ms [M, 3 runs each, scored test].

**7. <= 0.5 s median.** Only one model has been tuned: parakeet-v2 CPU INT8, step 300 ms, 32 real clips (2,415 words). Settings under 0.5 s median: 2 agree/hold 0 (316 ms median, p90 1,238 ms, WER 3.64%, 9.4 contradicted per 100) and 1 agree/hold 1 (312 ms, p90 3,372 ms, 6.58%, 12.5 per 100) [M]. **Step 150 ms through the same tuning: PENDING** (a 32-clip real-time capture is running; one run, not concurrent). **Not run, need your approval to download:** a cache-aware streaming model (Nemotron streaming 0.6B through sherpa, NeMo cache-aware; size not checked) and a Silero VAD (about 2.2 MB per its listing). I would rather qualify one model honestly than claim six: today only parakeet-v2 CPU INT8 has the data. v3 and Fluid Pro have **not** been tuned.

**8. Block splitting (recorded mode).** Whole file in one pass if <= 60 s; otherwise windows of **<= 20 s**, no overlap, each cut at the **quietest 200 ms frame (RMS) within the last 3 s of the window**, scanned every 100 ms; the cut is that frame's centre. No minimum block, no energy threshold, no silence-length rule.

```python
def snap_spans(a, window_s=20, search_s=3.0):
    sr = 16000; spans = []; s = 0; hop = sr // 5
    while s < len(a):
        e = min(len(a), s + int(window_s * sr))
        if e < len(a):
            lo, hi = e - int(search_s * sr), e
            e = min(range(lo, hi - hop, hop // 2), key=lambda i: float(np.sqrt(np.mean(a[i:i + hop] ** 2)))) + hop // 2
        spans.append((s, e)); s = e
    return spans
```

Result [M]: deletion audit on 45 long clips (15 each of ~60/120/180 s), parakeet-v2 INT8 CPU, 8 threads (stated in the audit script), counting runs of >= 5 consecutive deleted reference words: `single` pass 0 of 45, **`snap20` (this rule) 0 of 45**, a 30 s-window strategy (`nemo30c2`) 4 of 45. Files: `native/app.py` (function above), `bench/e9_audit.py`, `results/e9-deletion-audit.jsonl`, `bench/e3_windows.py`, `results/e3-windows-cpu-v2.jsonl`.

## 5. Why a Linux/Chrome pipeline fails in packaged Electron on Windows

**I have no experience packaging this in Electron on Windows. Everything in this section is reasoning, not experience [U].** The only related thing I measured was on Linux: ORT resolves external-data (`.onnx.data`) files **relative to the model file's directory** and rejected symlinked files, so keep each `.onnx` and its `.data` together as real files.

**9. Ten likely causes** (all [U]):

| # | Cause | Symptom | Detect in code | Fix |
|---|---|---|---|---|
| 1 | Visual C++ runtime missing on clean machines | exe exits immediately; exit code `0xC0000135` or `0xC000007B` | spawn a tiny self-test exe first; log exit code | ship the VC++ redistributable or link statically; check at install |
| 2 | DLL search path / `PATH` for spawned exes | "DLL not found" or silent exit | run each exe with `--version` at first launch | set `cwd` to the exe's folder; keep DLLs beside the exe |
| 3 | Antivirus quarantines or blocks the first run of an unsigned exe | file missing, access denied, long first run | check existence and hash after extract; time the first spawn | code-sign; install to a stable path; retry once; tell the user |
| 4 | `asar` vs `asarUnpack` for `.node`, `.wasm`, `.onnx`, exes | "cannot find module" or file not found inside `app.asar` | `path.includes('app.asar')` before spawn or load | unpack native files; use the `app.asar.unpacked` path |
| 5 | Non-ASCII or very long paths | open or spawn fails; external-data not found | run a self-test with the real user profile path | store under `%LOCALAPPDATA%\<App>`; use short folder names |
| 6 | `%TEMP%` execution restrictions or slow extraction (portable exe) | exe blocked or slow start | time the first launch; try executing from the target folder | installer into `%LOCALAPPDATA%`; do not run from `%TEMP%` |
| 7 | Loopback server and Windows Firewall prompt | prompt on first run or blocked connection | connect to your own port at startup | bind `127.0.0.1` only, or use stdio/named pipes |
| 8 | Microphone sample rate/format (44.1/48 kHz, Bluetooth headset 8-16 kHz profile) | garbled or silent text | read `AudioContext.sampleRate` and the track settings | resample to 16 kHz yourself; warn on a low-rate profile |
| 9 | GPU process crash or blocklist falls back to software | WebGPU unavailable or very slow | adapter probe plus a timed load test | refuse GPU, use CPU; record a per-machine verdict |
| 10 | Defender scanning large model files on first open | first model load takes seconds longer | time the first load vs the second | warm-read the file at install; exclude nothing silently; keep a persistent process |

**10. Pre-flight check.** I have none. What I would put in it [U]: (1) resolve all binary and model paths, reject any under `app.asar` or `%TEMP%`; (2) verify file sizes and SHA-256 of models; (3) spawn each exe with `--version` and a 1 s silent clip, log exit code and time; (4) detect missing VC++ runtime from exit codes; (5) write and read a file in the model folder with a non-ASCII name; (6) open the mic, report the sample rate; (7) run the GPU adapter probe; (8) record all of it as one JSON in `%LOCALAPPDATA%`.

**11. Windows-specific code paths.** No Windows experience from me [U]. Things I'd expect: rename-over-existing and deleting files that are loaded or scanned (retry with backoff); terminating child processes (kill the whole tree); path separators; console windows for spawned exes (hide them).

## 6. Machines and next measurements

**12. Native Windows run on the XPS 15: I can't do it.** My access to that laptop is a Chrome tab; I have no shell, and I can't run exes there. Instead I will provide `bench_model.py` (one JSON line per model: cold load ms, warm load ms, decode-only RTFx, and peak RSS) **PENDING: I will test it on the Linux host before sending it, and say so**. It uses the same ORT/onnx-asr setup as the recipe table and so covers Parakeet 0.6B INT8 only. It will not cover sherpa-onnx, Cactus or the 110M model, because I never ran them. Exact repeat commands will be in the script header.

**13. Whistle on music-over-speech or noisy speech: not tested.** No VAD (Silero or other) was tried. The only Whistle result is the 4 words on synthetic non-speech clips through an energy gate.

## Pending items (will be added to this file)

1. Step 150 ms emit tuning (capture running).
2. Live first-text, end-to-end finalize and emitted WER on 60/120/180 s clips.
3. `bench_model.py`, tested on Linux only.
