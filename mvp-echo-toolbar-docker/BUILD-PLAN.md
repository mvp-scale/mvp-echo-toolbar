# Build plan: one STT server for the toolbar (Docker first, Colab later)

Supersedes the step lists in `ALIGNMENT-PLAN.md` (Docker and Colab). The toolbar does not change.
Tags: **[V]** verified (source named), **[U]** unknown until a run. MM3 design check: see the end.

## Bottom line
- One Python server, `mvp-echo-toolbar-server/`, used by Docker now and Colab later.
- It loads **one model at start-up**, chosen by `MODEL=<registry id>` in `.env`. No live switching.
- Engine: the **sherpa-onnx 2.0.4 Python package (CUDA 12 wheel)** in process. The C++ websocket subprocess goes.
- Model files, sizes and checksums come from the toolbar's `model-registry.json`, read at run time.
- Same code and same image run with `PROVIDER=cpu` on this dev box. GPU-only steps are marked **[GPU]**.

## Target layout
```
mvp-echo-toolbar-server/            shared server (new; Colab fetches this folder later)
  echo_server/
    types.py config.py              step 0, captain
    registry.py fetch.py            lane A: resolve MODEL -> files, download, verify, convert
    engines/__init__.py sherpa.py   lane B: the engine seam + sherpa engine
    audio.py longaudio.py           lane B: ffmpeg decode, long-audio port
    app.py auth.py __main__.py      lane C: HTTP routes, keys, decode queue
  server-models.json                lane A: the small overlay (what the registry cannot say)
  tools/split_decoder_joint.py      lane A: Phonon conversion (from the P6 probe scripts)
  tests/  tests/contract/           pytest per lane; Node contract tests (lane D)
  requirements.txt                  lane D
mvp-echo-toolbar-docker/            deploy only
  Dockerfile docker-compose.yml docker-compose.gpu.yml .env.example keys/   lane D
.dockerignore (repo root)           lane D: whitelist the server folder and the registry file
```
Build context is the repo root (`context: ..`), so the image can copy the registry without a copy in git.
The root `.dockerignore` excludes everything except `mvp-echo-toolbar-server/` and
`mvp-echo-toolbar/app/stt/model-registry.json` (keeps `node_modules` out of the build).

## Config (env, read once at start)
| Name | Default | Meaning |
|---|---|---|
| `MODEL` | `local-parakeet-v2` | registry id to load (ruling 2) |
| `VARIANT` | overlay, else row `defaultVariant` | for the int8-vs-float A/B |
| `PROVIDER` | `cuda` (image), `cpu` (dev `.env`) | sherpa provider |
| `ALLOW_CPU_FALLBACK` | `0` | `PROVIDER=cuda` with no GPU: refuse to start, do not run slow |
| `NUM_THREADS` | `4` | CPU threads |
| `MODEL_DIR` / `REGISTRY_PATH` / `KEYS_FILE` | `/models`, `/app/model-registry.json`, `/keys/api-keys.json` | paths |
| `QUEUE_MAX` | `8` | waiting requests before 503 |
| `PORT` / `HOST_PORT` / `GPU_DEVICE` | `8000` / `20300` / `0` | compose only for the last two |
| `HF_TOKEN` | empty | optional |

`.env.example` (GPU box): `COMPOSE_FILE=docker-compose.yml:docker-compose.gpu.yml`, `PROVIDER=cuda`.
Dev box `.env`: `COMPOSE_FILE=docker-compose.yml`, `PROVIDER=cpu`. Compose reads `COMPOSE_FILE` from `.env` [V Docker docs, envvars].
So `docker compose up -d` is the only command on both boxes. The GPU file adds the nvidia device
reservation with `device_ids: ["${GPU_DEVICE}"]`. A second 3090 = a second project:
`docker compose -p echo-gpu1 --env-file gpu1.env up -d` (own `HOST_PORT`, `GPU_DEVICE`, maybe another `MODEL`).
The model volume gets a fixed `name: mvp-echo-models` so both projects share downloads (a file lock guards each model folder).

## Endpoints (the toolbar contract)
- `GET /health`, never needs a key: `{"status":"ok"|"loading"|"degraded","engine":{"state":"downloading"|"loading"|"loaded"|"failed","model_id","variant","provider"}}`. The toolbar reads both shapes [V remote-adapter.js:299-311].
- `GET /v1/models`: `{"object":"list","data":[{"id":<MODEL>,"label":<row short> + " (server)","group":"gpu","active":true}]}`. The toolbar maps id, label, group, active [V remote-adapter.js:403-408].
- `POST /v1/audio/transcriptions`, multipart `file`, `model`, `response_format`, `language`. Any `model` value is accepted; the loaded model answers. `verbose_json` -> `{"text","language","duration","model"}`; `json` -> `{"text"}`; `text` -> plain.
- `POST /v1/models/switch`: **no route**. FastAPI answers 404 `{"detail":"Not Found"}`; the toolbar reads that as "unsupported" [V remote-adapter.js:365].
- Status codes. The toolbar retries 500-504 twice, and network errors with type `system` [V remote-adapter.js:528-559]. So:
  400 for audio ffmpeg cannot read (a retry would not help). 503 while loading or when the queue is full (a retry helps).
  500 only for an engine fault. No server deadline: the toolbar's own 120 s timeout ends a slow call, and it does not retry that.
- One GPU decode at a time (one worker thread; sherpa releases the GIL in `decode_stream(s)` [V v2.0.4 `python/csrc/offline-recognizer.cc:160-170`]).
  Requests wait in a FIFO. A request whose client has gone is skipped. Long audio checks between windows and stops early.

## Engine seam (`engines/__init__.py`; non-sherpa engines plug in here)
```python
class Engine(Protocol):
    def load(self, spec: ModelSpec, provider: str, threads: int) -> None: ...   # files already verified on disk
    def decode(self, pcm: np.ndarray, words: bool) -> DecodeResult: ...           # 16 kHz mono float32, one window
    def decode_batch(self, wins: list[np.ndarray], words: bool) -> list[DecodeResult] | None: ...  # None = no batch
    def info(self) -> dict: ...                                                    # provider really used, load ms
# DecodeResult = {text: str, words: list[TimedWord] | None}; TimedWord = {text, start_time, end_time}
ENGINES = {"sherpa-transducer": "echo_server.engines.sherpa:Transducer",
           "sherpa-nemo-ctc":   "echo_server.engines.sherpa:NemoCtc"}   # "module:Class", imported lazily
```
- The engine key is the row's `loader` (or the overlay's `engine`). Only the chosen engine's module is imported,
  so only one ONNX Runtime is ever loaded in a process (sherpa bundles its own; `onnxruntime-gpu` engines bring another).
- A non-sherpa engine adds one entry, one module, its pip needs, and nothing else. Long audio, auth, queue and fetch are shared.
  A streaming model (Nemotron) still answers `decode(window)`; the seam has no streaming route.
- Note for the non-sherpa researcher: sherpa-onnx 2.0.4 Python has `OfflineRecognizer.from_cohere_transcribe(encoder, decoder, tokens, ...)`
  [V v2.0.4 `sherpa_onnx/offline_recognizer.py:1530`]. Cohere may fit the sherpa engine. `NON-SHERPA-GPU.md` says no sherpa runs it.

## The models (sherpa five first)
| `MODEL` | Engine | Files from | Fetch |
|---|---|---|---|
| `local-parakeet-v2` (default) | transducer | own row, int8 | k2 archive in the row (482,440,461 B, sha256 `6fc4426b…`) [V GitHub API digest = row] |
| `local-parakeet-redux` | transducer | own row, int8 | k2 archive in the row (327,703,955 B, `6f76c0ff…`) [V same] |
| `local-fluid-speech-pro` | transducer | own row, int8, 3 `.data` sidecars, `vocab.txt` as tokens | HF pinned revision `fa588e9` |
| `local-fast` (110M CTC) | nemo-ctc | own row (names, bytes) | overlay: `sherpa-onnx-nemo-parakeet_tdt_ctc_110m-en-36000-int8.tar.bz2`, 104,337,827 B, sha256 `17f945007b52ccd8…` [V GitHub API]; inside, `model.int8.onnx` 131,652,171 B and `tokens.txt` 9,953 B, equal to the row [V tar listing] |
| `local-phonon-2.5-en` | transducer | `webgpu-phonon-2.5-en` row, fp32 files (HF pinned `81c9871`) | overlay `transform: split-decoder-joint` |
| Cohere Nano, Whistle, Fluid Mini, Nemotron | per `research/NON-SHERPA-GPU.md` | their rows | after step 8 |
- `webgpu-*` ids of the same model are accepted as `MODEL` too (overlay `aliases`), and load the row above.
- **Derive rules** (port of the toolbar's `model-store.js:171-214`): a variant `archive` wins; else HF `upstream.repo` + `revision`
  (`parts` are ignored for HF); else the overlay; else refuse with the row's `statusReason`.
- **Verify**: archive bytes + sha256; each extracted file's bytes, and sha256 when the row has one (local-fast has none).
  Tar names start with `./` in the 110M archive [V]: normalise before matching the `root`.
  Sidecars (`sidecarOf`) sit beside their parent under the same name. Write to a temp name, rename when verified, then a `.ok.json` stamp.
  Next start trusts the stamp when the row's hashes match it, so 2.5 GB is not re-hashed every boot.
- **Phonon conversion**: split the NeMo-style `decoder_joint-model.onnx` into `decoder.onnx` + `joiner.onnx`, add sherpa metadata to the
  encoder (P6 probe, `_review/full-scan/all-models-plan.md:26`: same graph as Fluid, WER 0 on 2.0.4 CPU) [V for Fluid, U for Phonon].
  Load the 2.4 GB encoder with `load_external_data=False` and edit metadata only; protobuf cannot save it whole.
  Converting on the server from the public files avoids the hosting block that stopped the toolbar row.
- **Flags**: transducer rows -> `from_transducer(..., model_type="nemo_transducer")`; CTC -> `from_nemo_ctc(model, tokens)`. Same as the
  toolbar's command lines (`loaders/sherpa-transducer.js`, `sherpa-nemo-ctc.js`) [V v2.0.4 signatures]. `chdir` into the model folder before
  loading, as the toolbar does for the `.data` sidecars (row note on local-fluid-speech-pro).
- CPU evidence for four rows: WER 0 on `ref.wav` with sherpa 2.0.4 [V registry `evidence`]. On CUDA [U] for all five.

## Long audio (`longaudio.py`, port of `long-transcribe.ts`)
- Limits per row: `recorded` merged over `recordedDefaults` (90 s single pass, 30 s chunks, 2 s context) [V registry].
- Port all of it: window plan, empty-window retry with 1 s more context, word-midpoint join, text-seam merge fallback.
- Words come from sherpa `result.tokens` + `result.timestamps` [V v2.0.4 bindings]: a token starting with a space starts a word.
  Any window without times -> text merge for the whole file, as the TS does.
- `batch` is 1 for the sherpa rows. `decode_batch` uses `decode_streams` (one padded encoder run [V sherpa source]); batch > 1 only after the GPU parity A/B.
- Audio: `ffmpeg -nostdin -i <file> -ac 1 -ar 16000 -f f32le -`. No `-af` filters (house rule). `duration` = samples / 16000.

## Keys (ruling 3)
- Compose mounts the **folder** `./keys:/keys:ro`, never the file. A missing folder is created empty by Docker, which simply means "open".
- No `api-keys.json` -> open, one loud start-up line `keys: OFF`. File present -> Bearer enforced on every route except `/health`.
- Same format as today (`{"keys":[{"key","name","active"}]}`); only `active` keys count; compare with `hmac.compare_digest`; 401 body `{"error":"Invalid or missing API key"}`.
- File present but unreadable, bad JSON or zero active keys -> **closed** (all 401) and a loud log. Never silently open.
- Re-read when the file's mtime changes, so key edits need no restart.
- Move today's untracked `mvp-echo-toolbar-docker/api-keys.json` to `keys/api-keys.json`; `keys/.gitignore` ignores `*.json` except the example.
- `auth-proxy.py` and `usage.json` go. Usage becomes one log line per request (key name, audio seconds). Reversible decision.

## Steps (each runs here on CPU unless marked [GPU])
| # | Step | Lane | Test that must pass |
|---|---|---|---|
| 0 | Scaffold, `types.py`, `config.py` (the seam and spec types above) | captain | `python -m echo_server --print-config` shows the resolved config; pytest collects |
| 1 | Registry resolver + fetcher + overlay | A | unit: fake HTTP; bad sha256 refused; `./` names; sidecars placed; stamp reused. Real: fetch `local-fast` and `local-parakeet-v2` here |
| 2 | Sherpa engine, ffmpeg decode, long-audio port | B | `ref.wav` WER 0 vs `ref.txt` for local-fast and v2 (PyPI CPU wheel 2.0.4); pytest port of `test/recorded-long.test.mjs` cases |
| 3 | HTTP app, keys, queue | C | fake engine: all routes; switch -> 404 `{"detail":"Not Found"}`; keys off / on / broken file; `/health` open; queue full -> 503; gone client skipped |
| 4 | Contract on a native CPU run | D | Node test drives the real `RemoteAdapter` (with `testkit/electron-stub`, as `test/remote-bounded.test.js` does) at the server: `ref.wav` and a `.webm` made from it, WER 0; `listModels` = 1 active; health `loaded`; `switchModel` -> `unsupported`; wrong key -> 401. Then `scripts/eval-models.mjs` with a transcriber that POSTs to the server |
| 5 | Image + compose, CPU | D | `docker compose up -d` here with `PROVIDER=cpu`, the **CUDA wheel** inside; step 4 tests against the container |
| 6 | The other three sherpa models on CPU (Redux, Fluid Pro, Phonon with conversion) | A then B | each: `ref.wav` WER 0 (registry evidence; Phonon has none, same bar); 10-min clip (below) WER <= 2 %, time recorded |
| 7 | **[GPU]** 3090 deploy, sherpa five | captain on the GPU box | steps 4-6 tests with `PROVIDER=cuda`; `/health` says `cuda`; 10-min clip < 120 s per model (expect far less) |
| 8 | **[GPU]** A/B: int8 vs float per model; batch 1 vs 8 | captain | per model: load ms, warm rtf, 10-min seconds, WER, VRAM. Defaults move into the overlay only on lower-or-equal WER |
| 9 | Non-sherpa engines into the seam (`NON-SHERPA-GPU.md`) | new lane later | same tests per model; CPU first where the engine allows |
| 10 | Retire old files | D | after step 5: delete `bridge.py`, `ports.py`, `adapters/`, `entrypoint.sh`, `Dockerfile.bridge`, `auth-proxy.py`, `test_resilience.py`, `usage.json`; rewrite README; one line atop `ALIGNMENT-PLAN.md` pointing here |
| 11 | Colab (later, second) | later | notebook cell 9 fetches `mvp-echo-toolbar-server/` and the registry at a pinned commit instead of writing an inline copy; T4; quick tunnel |

**10-min clip**: built here by a script in `tests/contract/` from `ref.wav` repeated with 0.5 s gaps to 600 s; the reference is
`ref.txt` repeated. The lab's real canary `lsc-000.wav` lives only in `/tmp` [V], so it is not the bar.
**Pass bar** (from the brief): the toolbar client works; server WER <= registry WER on the same audio; 10-min recording < 120 s on GPU.

## Crew lanes (disjoint files, for a Sonnet captain)
- **Captain** first writes `types.py`, `config.py` and the package skeleton (step 0), then forks A, B, C, D in parallel. Lanes code against `types.py` only.
- **A, models**: `registry.py`, `fetch.py`, `server-models.json`, `tools/split_decoder_joint.py`, `tests/test_registry.py`, `tests/test_fetch.py`.
- **B, engines**: `engines/*`, `audio.py`, `longaudio.py`, `tests/test_engine_sherpa.py`, `tests/test_longaudio.py`.
- **C, http**: `app.py`, `auth.py`, `__main__.py`, `tests/test_app.py`, `tests/test_auth.py`.
- **D, deploy + contract**: `mvp-echo-toolbar-docker/{Dockerfile,docker-compose.yml,docker-compose.gpu.yml,.env.example,keys/}`, root `.dockerignore`,
  `requirements.txt`, `tests/contract/*`, step 10 deletions and README.
- Image (lane D): `nvidia/cuda:12.8.1-cudnn-runtime-ubuntu24.04`, Python 3.12 venv, apt `ffmpeg`,
  `pip install "sherpa-onnx==2.0.4+cuda12.cudnn9.onnxruntime1.28.2" -f https://k2-fsa.github.io/sherpa/onnx/cuda.html`, plus `onnx` (Phonon split), FastAPI, uvicorn, python-multipart, numpy.

## Research answers
1. **Engine: Python package, in process.** The CUDA 12 / cuDNN 9 / ORT 1.28.2 wheel exists for 2.0.4, cp310-cp315, linux x86_64 [V k2-fsa.github.io/sherpa/onnx/cuda.html];
   the docs call it "CPU + CUDA 12.8 + cuDNN 9", one wheel for both [V sherpa install docs via Context7]. It gives `from_transducer(model_type=...)`,
   `from_nemo_ctc`, `decode_streams` batching, token times, and drops the 636-line websocket manager with its 120/130 s timers (MM3-0056/0057 gaps).
   Cost: a native crash takes the server down. Answer: `restart: unless-stopped` restarts the container, and with one model per server
   that is the same isolation the subprocess gave. Kept C++ fallback: `sherpa-onnx-offline-websocket-server` from the
   `v2.0.4 ...-cuda-12.x-cudnn-9.x-onnxruntime1.28.2-linux-x64-gpu` asset, only if the wheel fails step 5 or 7.
2. **int8 on CUDA: expect it to be no faster, maybe slower; measure.** ORT says GPU quantization gains need Tensor-Core int8 and go through the
   TensorRT EP, and that quantize/dequantize overhead "is not rare" to make things slower
   [V onnxruntime.ai/docs/performance/model-optimizations/quantization.html]. The sherpa int8 files are CPU-oriented dynamic quantization [U on CUDA].
   Float candidates for step 8: v2 `sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-fp16.tar.bz2` (1,120,982,957 B; no API digest, hash it on fetch) and
   110M `..._110m-en-36000.tar.bz2` (434,206,949 B, `c3305c7f…`) [V GitHub API]; Fluid Pro and Phonon fp32 via the split of their webgpu rows;
   Redux 4-bit split (P6). These go in the overlay as extra `VARIANT`s. Decide on the 3090, not here.
3. **Do the sherpa five load with the registry's flags?** v2, Redux, Fluid Pro, 110M: yes on CPU, WER 0 under sherpa 2.0.4 [V registry evidence].
   Fluid Pro needs `vocab.txt` as `--tokens` and its `.data` files beside the models [V row]. Phonon: no sherpa files in the registry; convert (above) [U].
   On CUDA: [U] for all five until step 7.
4. **Base image**: ORT 1.27-1.30 CUDA 12 builds "require CUDA 12.8 or newer" and cuDNN 9 [V ORT CUDA EP docs]. Today's `cuda:12.6.3` image is too old.
   Use `12.8.1-cudnn-runtime-ubuntu24.04` [V Docker Hub tag]. Host driver: CUDA 12.8 Update 1 wants Linux >= 570.124.06 [V NVIDIA CUDA release notes];
   the 3090 box's driver [U], check `nvidia-smi` first. A 3090 (Ampere, sm_86) is covered by CUDA 12.8 [V general NVIDIA support].
5. **Colab tunnel**: Cloudflare now documents a **125 s** default Proxy Read Timeout before a 524 (page updated Jul 23, 2026), not 100 s
   [V developers.cloudflare.com/.../error-524/]. The toolbar gives up at 120 s first [V remote-adapter.js:118] and does not retry 524.
   Quick Tunnels: 200 in-flight requests, no SSE, no uptime promise [V developers.cloudflare.com/.../trycloudflare/].

## Open risks
- **Urgent**: the P6 split scripts exist only in `/tmp/probe-scripts/split-*.py` [V]. Copy them into the repo before `/tmp` is cleared (lane A input).
- The CUDA wheel on a box with no GPU: CPU should work (CUDA libraries load only for the CUDA provider) [U]; step 5 proves it.
- `PROVIDER=cuda` silently running on CPU would look like a slow server. Start-up refuses unless `ALLOW_CPU_FALLBACK=1`; `/health` shows the real provider.
- sherpa may load models from memory, so `.data` sidecars may need the working folder; `chdir` covers it [U on Python].
- fp16 archive input types under sherpa on CUDA [U]. Batched decode vs single decode parity [U] (toolbar has `scripts/batched-parity-probe.mjs`).
- ORT 1.28.2 (server) vs the toolbar's Windows sherpa build may differ slightly in output [U]; WER bars catch real drift.
- Two containers on one volume could race a download: a per-model `flock`.
- Old named volume `mvp-echo-toolbar-docker_mvp-models` is not reused; first start downloads again (482 MB for v2).
- Colab T4 speed for a 10-min recording under 120 s [U].
- Dropping `usage.json` loses per-key totals; logs keep the raw data.

## MM3
- **MM3-0058** (loop, quick, 10 stories, 120 questions): **gate fail**. The scores are almost the same for every story
  (Q5 "rule backed by a source or test" about 0.2, Q11 "concrete enough" about 0.2, Q6 "could fail silently" about 0.67, route "none-fits").
  A loop reads no files, so it judged story names, not this text. Own reading: not evidence for or against the plan.
  Its one distinct signal: `deploy/int8-ab-on-gpu` is the riskiest (risk "high", p 0.51). That matches research answer 2; step 8 owns it.
- Earlier gaps cited from MM3-0056/0057 (via the brief). Not run: `drill` on any story, `class` on built code (nothing is built yet).
