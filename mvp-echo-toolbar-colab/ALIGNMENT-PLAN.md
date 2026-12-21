# Aligning this Colab server with the current toolbar

The toolbar (3.2.15) does **not** change. This notebook and `server.py` are the part that is out of date (Feb 2026). This plan brings them up to what the toolbar already sends and expects. Plan only, no code. Tags: **[V]** read in the code, **[U]** unknown until a real run.

## What the toolbar sends and expects (fixed; this server must match)
- `POST /v1/audio/transcriptions`, multipart: `file`, `model`, `response_format=verbose_json`, `language`, header `Authorization: Bearer <key>` [V] (toolbar `remote-adapter.js:106-113, 485-491`).
- Recorded dictation uploads one `recording.webm` (up to 10 minutes); live typing uploads many `chunk.wav` files [V].
- It reads `text`, `language`, `duration`; lists models with `GET /v1/models` [V]. It sends the default model id `gpu-english` unless the user picks a server model [V].

## What this server does today
Parakeet TDT 0.6B v2 int8 only, on sherpa-onnx (default CUDA on Colab's T4); `/health`, `/v1/models` (needs a bearer), `/v1/audio/transcriptions`; accepts `model` but has one model; any non-empty bearer is accepted and the key `SK-COLAB-COMMUNITY` is fixed in the code (`server.py:44-56, 204-256`) [V]. No `/v1/models/switch` [V].

## Gaps
1. `gpu-english` matches no model id here.
2. Long recordings: one whole-file decode; the lab found Parakeet v2 fails on single passes between about 5 and 10 minutes [U on this server].
3. `recording.webm` decoding is assumed, not checked [U].
4. Whether the transcription route (not just `/v1/models`) checks the bearer [U].
5. Never re-run since February; the notebook's sherpa-onnx download is not pinned to the toolbar's 2.0.4 [U].
6. The "Open in Colab" badge points at `main`, which only has this folder after the next release to `main`.

## Steps, in order (S small, M medium)
1. **S** Run the notebook end to end on a free T4; transcribe `mvp-echo-toolbar/test/fixtures/wine-ref/ref.wav` and a `.webm`. Record text, time and any failure.
2. **S** Pin sherpa-onnx to 2.0.4 in the notebook.
3. **S** Accept `gpu-english` as an alias for the one model; return that model in `/v1/models`.
4. **M** Long audio: window recordings with 30 s chunks and 2 s of context each side. Test: a 10-minute clip.
5. **S** Decide the key policy: keep the open community key (documented as testing only) or generate a random key per session; make sure the transcription route enforces it the same way as `/v1/models`.
6. **M** Share the server code with `mvp-echo-toolbar-docker` so there is one server, not two; Colab stays Parakeet v2 only (free GPU).
7. **S** Check the badge link after the next release to `main`.

## Not in scope
More models than Parakeet v2 on the free T4, a streaming endpoint, and any toolbar change.
