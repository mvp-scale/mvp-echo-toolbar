# MVP-Echo speech-to-text server (Docker)

One container, one model, one URL. The toolbar talks to it as a "remote" engine.
Design and test plan: `BUILD-PLAN.md`. The server code lives in `../mvp-echo-toolbar-server/`.

## Run it on a GPU box (RTX 3090)

Needs Docker with the NVIDIA Container Toolkit and a driver of 570.124.06 or newer (CUDA 12.8). Check first:
`nvidia-smi`, then `docker run --rm --gpus all nvidia/cuda:12.8.1-base-ubuntu24.04 nvidia-smi`.

```bash
cd mvp-echo-toolbar-docker
cp .env.example .env          # pick MODEL, ports
docker compose up -d --build
curl http://localhost:20300/health
```

The first start downloads the model into the `mvp-echo-models` volume (about 0.5 GB for the default). `/health` says
`"status":"ok"` when ready. If the model cannot load, it says `degraded` and why, and Docker marks the container unhealthy.

## Who can reach it

Only this machine, until `.env` says `HOST_BIND=0.0.0.0`. Set that only after `keys/api-keys.json` exists.
Then in the toolbar: Settings, remote endpoint `http://<box>:20300`, and the key.

Copy `keys/api-keys.example.json` to `keys/api-keys.json` and set long random keys (git ignores it).

- No key file: the server is open, and the log says `keys: OFF`.
- With one, every route except `/health` needs `Authorization: Bearer <key>`. Only `"active": true` keys count.
- A file that is unreadable or has no active key: everything answers 401. Edits need no restart.

## Choose the model

Set `MODEL` in `.env`, then `docker compose up -d`. One model per server; no switching while it runs.

| `MODEL` | What it is |
|---|---|
| `local-parakeet-v2` (default) | NVIDIA Parakeet 0.6B v2 |
| `local-parakeet-redux` | Parakeet Redux |
| `local-fluid-speech-pro` | Fluid Speech Pro |
| `local-phonon-2.5-en` | Phonon 2.5 English (converted on first start) |
| `local-fast` | Parakeet 110M, the smallest |

To download a model ahead of time:

```bash
docker compose run --rm --no-deps -e VARIANT= echo-server python -m echo_server.fetch local-parakeet-redux
```

`VARIANT` picks another file set of a model (`fp16` for v2); empty means the default (int8 for v2). v2's int8 and
fp16 share one folder, and the last one fetched owns it, so switching may download again.

## Limits and other settings

Uploads over `MAX_UPLOAD_MB` (200) get 413; audio longer than `MAX_AUDIO_S` (1800 seconds) gets 400.
The rest is listed in `.env.example`. With `PROVIDER=cuda` and no usable GPU the server refuses to start unless `ALLOW_CPU_FALLBACK=1`.

## A second GPU

A second project with its own settings file; both share the model volume:

```bash
cp .env gpu1.env              # then set HOST_PORT=20301, GPU_DEVICE=1, MODEL=...
docker compose -p echo-gpu1 --env-file gpu1.env up -d
```

## A box with no GPU

```bash
printf 'COMPOSE_FILE=docker-compose.yml\nPROVIDER=cpu\nMODEL=local-fast\nHOST_PORT=20301\n' > dev.env
docker compose --env-file dev.env up -d --build
```

Without Docker, from `mvp-echo-toolbar-server/`: `tests/contract/run_native.sh local-fast` starts the server, runs
the toolbar contract tests and stops it (`LONG=1` adds the 10-minute clip, `KEYS=1` turns keys on).
