# Server alignment plan: Colab and Docker vs the current toolbar (3.2.15)

Plan only, no code. Written 2026-12-21 from three bounded lookups. Tags: **[V]** read in the code (file:line), **[R]** my reading, **[U]** unknown until a real run.

## Bottom line
The Docker and Colab servers speak the same call the toolbar's External server already makes, so **the interface mostly lines up**. The gap is **models, model selection, and long recordings**, not the protocol. Neither server has been run in months **[U]**.

## What each side has today

| | Toolbar (in the app) | `mvp-echo-toolbar-docker` | `mvp-echo-toolbar-colab` |
|---|---|---|---|
| Models | 17 registry rows: Parakeet v2, Redux, Fluid Pro, 110M, Fluid Mini, Cohere, Whistle, Phonon, Nemotron (CPU and GPU variants) | Parakeet v2 and v3 int8 (entrypoint.sh:15-18) | Parakeet v2 int8 only (server.py:44) |
| Engine | sherpa-onnx, ORT, ORT-Web, parakeet.js, Cactus, custom streaming | sherpa-onnx C++ server | sherpa-onnx C++ server |
| Device | CPU or GPU | GPU (CUDA) | GPU (default) |
| Live | in-app loop | whole-file requests only | whole-file requests only |

## Where the toolbar's models fit on a sherpa-onnx server [R]
Loader names are from the registry; "sherpa" means the toolbar's own CPU rows already use sherpa-onnx.

| Toolbar model | Loader | On the server today | Could the server run it? |
|---|---|---|---|
| Parakeet v2 | sherpa-transducer | yes, both | already there |
| Parakeet v3 | not in toolbar | Docker only | n/a |
| Redux | sherpa-transducer | no | yes, add a model entry (same archive the toolbar uses) |
| Fluid Pro | sherpa-transducer | no | yes, same |
| 110M (fast) | sherpa-nemo-ctc | no | yes, same |
| Fluid Mini | ORT (fluid-mini-ort) | no | not on sherpa; needs ONNX Runtime |
| Cohere | ORT (cohere-ort) | no | not on sherpa; needs ONNX Runtime |
| Whistle | Cactus | no | not on sherpa; needs Cactus |
| Phonon | parakeet.js / CPU unavailable | no | no sherpa path in the registry |
| Nemotron | custom streaming (ORT-Web) | no | not through this API (no streaming endpoint) |

## The call itself: what lines up
- Toolbar sends `POST /v1/audio/transcriptions` with `file`, `model`, `response_format=verbose_json`, `language`, and `Authorization: Bearer` (remote-adapter.js:106-113, 485-491) **[V]**.
- Both servers accept those fields and answer `verbose_json` with `text`, `language`, `duration` (docker bridge.py:209-310; colab server.py:252-293) **[V]**. The toolbar reads only those three (remote-adapter.js:142-159), so no word timestamps are needed today **[V]**.
- Toolbar lists server models with `GET /v1/models` and switches with `POST /v1/models/switch` (remote-adapter.js:393, 348) **[V]**; Docker provides both, Colab provides only the list **[V]**.
- Live typing posts each chunk as a normal `chunk.wav` file (engine-manager.js:780) **[V]**. The servers handle that as an ordinary request, so live works in principle, but it re-sends a growing buffer every ~300 ms, which a server must keep up with **[R, U]**.

## The gaps, biggest first
1. **Models.** The servers run one or two Parakeet models. Redux, Fluid Pro and 110M can be added to the Docker server with model entries (they are sherpa models the toolbar already uses). Fluid Mini, Cohere, Whistle, Phonon and Nemotron cannot run on sherpa-onnx.
2. **The `model` field is ignored.** Docker accepts `model` but does not route by it (bridge.py:210-222) and relies on `/v1/models/switch`; Colab has one model **[V]**. The toolbar sends `model` on every request and has a hard-coded default, `gpu-english` (remote-adapter.js:62, 576), which matches no server id **[V]**.
3. **Long recordings [R, U].** The toolbar uploads up to 10 minutes as one `recording.webm` (remote-adapter.js:108-109). The lab found Parakeet v2 single-pass fails between about 5 and 10 minutes; the servers do whole-file decoding with no chunking. Not tested on sherpa's C++ server.
4. **Two server codebases.** Docker's bridge and Colab's `server.py` duplicate the same job.
5. **Auth.** Colab accepts any non-empty bearer and has a fixed community key in the code (server.py:56, 204-210). Docker's key check lives in `auth-proxy.py`, not in the bridge (port 8000 must stay unexposed) **[V]**. `api-keys.json` is no longer committed; an example template replaces it.
6. **Live over the network [U].** No streaming endpoint exists; speed depends on the server GPU and the link.

## Ordered steps (each small; effort S/M/L)
1. **S** Run both servers once and transcribe the reference clip (`test/fixtures/wine-ref/ref.wav`). Proves they still start; records text and time.
2. **M** Make the Docker server honor `model` on each request and list its real models in `/v1/models`. Test: two models, each returns its own text.
3. **M** Add Redux, Fluid Pro and 110M to the Docker model map, taking sources and checksums from the toolbar registry rather than copying them. Test: reference clip per model within the usual word-error budget.
4. **M** Toolbar side: remove the hard-coded `gpu-english` default; show the server's models as rows in the picker; one selection applies to both modes (already the rule). Test: connect to the server, see its rows.
5. **M** Long audio on the server: window long recordings with the same 30 s / 2 s method the toolbar uses. Test: a 10-minute clip on the server.
6. **S** Measure live typing against the server (latency and server load). Decide supported or not.
7. **M** One shared server code for Docker and Colab; Colab keeps Parakeet v2 only because the free GPU is small.
8. **L, optional** Fluid Mini, Cohere, Whistle on the server: needs ONNX Runtime and Cactus engines. Only if wanted.

## What not to do
- Don't build a streaming endpoint (Nemotron stays in-app).
- Don't add per-model special cases in the servers; keep model definitions as data shared with the toolbar registry.
- Don't keep two server codebases.

## Unknowns that need a real run
Whether either server still starts; sherpa-onnx versions; CPU fallback on Docker; long-audio behavior; live-chunk load; whether Colab's transcription route checks the key.
