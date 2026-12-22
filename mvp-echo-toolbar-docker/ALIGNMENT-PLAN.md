**Superseded:** the current plan is [BUILD-PLAN.md](BUILD-PLAN.md).
# Aligning this Docker server with the current toolbar

The toolbar (3.2.15) does **not** change. This server is the part that is out of date (Feb to Mar 2026). This plan brings it up to what the toolbar already sends and expects. Plan only, no code. Tags: **[V]** read in the code, **[U]** unknown until a real run.

## What the toolbar sends and expects (fixed; this server must match)
- `POST /v1/audio/transcriptions`, multipart: `file`, `model`, `response_format=verbose_json`, `language`, header `Authorization: Bearer <key>` [V] (toolbar `remote-adapter.js:106-113, 485-491`).
- Recorded dictation uploads one `recording.webm` (up to 10 minutes). Live typing uploads many `chunk.wav` files, each a normal request [V].
- It reads `text`, `language`, `duration` from the reply [V]. It lists models with `GET /v1/models` and switches with `POST /v1/models/switch` [V].
- It sends the default model id `gpu-english` unless the user picks a server model [V].

## What this server does today
Parakeet TDT 0.6B v2 and v3 (int8) on sherpa-onnx with CUDA; endpoints `/health`, `/v1/models`, `/v1/models/switch`, `/v1/audio/transcriptions` (`bridge.py:148-209`); the `model` field is accepted but not used to pick the model; the key check is in `auth-proxy.py` (port 20300) and the bridge (port 8000) has none [V].

## Gaps
1. Only two models. The toolbar's sherpa-based CPU models (Redux, Fluid Pro, the 110M model) are not available here.
2. `model` is ignored, and `gpu-english` matches no id.
3. Long recordings: one whole-file decode. The lab found Parakeet v2 fails on single passes between about 5 and 10 minutes [U on this server].
4. `recording.webm` decoding is assumed, not checked [U].
5. The server has not been run in months; sherpa-onnx version is unpinned relative to the toolbar's 2.0.4 [U].

## Steps, in order (S small, M medium)
1. **S** Build and start it; transcribe `mvp-echo-toolbar/test/fixtures/wine-ref/ref.wav`; also send a `.webm`. Record text, time, and any failure.
2. **S** Pin the sherpa-onnx version to the toolbar's (2.0.4) so the same model files behave the same.
3. **M** Honor `model` on every request. Accept `gpu-english` as an alias for the default model. List the real models in `/v1/models`.
4. **M** Add Redux, Fluid Pro and the 110M model to the model map. Take the sources and checksums from the toolbar's `model-registry.json` rows (`local-parakeet-redux`, `local-fluid-speech-pro`, `local-fast`), not copies. Test: the reference clip per model.
5. **M** Long audio: window recordings with 30 s chunks and 2 s of context each side, as the toolbar does. Test: a 10-minute clip.
6. **S** Keep the bridge unexposed (only 20300 on the host); copy `api-keys.example.json` to `api-keys.json` (the real file is not committed).
7. **S** Measure live chunk uploads: latency and GPU load. Decide supported or not.
8. **M** Share the server code with `mvp-echo-toolbar-colab` so there is one server, not two.

## Not in scope
Fluid Mini, Cohere, Whistle, Phonon and Nemotron (they need other engines), a streaming endpoint, and any toolbar change.

## Note after the folder rename
The Docker project name follows the folder, so the model volume is now `mvp-echo-toolbar-docker_mvp-models`; a volume under the old name would need copying or a fresh download.
