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
`loading` until it is ready, then `loaded`. In the toolbar: Settings, remote endpoint `http://<box>:20300`, and the key if you set one.

## Choose the model

Set `MODEL` in `.env`, then `docker compose up -d`. One model per server; no switching while it runs
(the toolbar sees that as "this server does not support switching").

| `MODEL` | What it is |
|---|---|
| `local-parakeet-v2` (default) | NVIDIA Parakeet 0.6B v2 |
| `local-parakeet-redux` | Parakeet Redux |
| `local-fluid-speech-pro` | Fluid Speech Pro |
| `local-phonon-2.5-en` | Phonon 2.5 English (converted on first start) |
| `local-fast` | Parakeet 110M, the smallest |

`VARIANT` picks another file set of the same model (for example a float build); leave it empty for the default.
Other settings (`NUM_THREADS`, `QUEUE_MAX`, `ALLOW_CPU_FALLBACK`, `HF_TOKEN`) are listed in `.env.example`.
With `PROVIDER=cuda` and no usable GPU the server refuses to start unless `ALLOW_CPU_FALLBACK=1`.

## A second GPU (second 3090)

Same folder, a second project with its own settings file (own port, GPU number, maybe another model):

```bash
cp .env gpu1.env              # then set HOST_PORT=20301, GPU_DEVICE=1, MODEL=...
docker compose -p echo-gpu1 --env-file gpu1.env up -d
```

Both projects share the `mvp-echo-models` volume, so a model downloads once.

## API keys

Put `keys/api-keys.json` in place (copy `keys/api-keys.example.json`, set long random keys). The folder is mounted read-only.

- No `api-keys.json`: the server is open, and the log says `keys: OFF`.
- File present: every route except `/health` needs `Authorization: Bearer <key>`. Only keys with `"active": true` count.
- File present but unreadable or with no active key: everything answers 401. It never falls back to open.
- Edits are picked up without a restart.

`keys/*.json` is git-ignored except the example. The old `api-keys.json` in this folder is not used by the new server;
copy its keys into `keys/api-keys.json` when you are ready.

## Run it on this dev box (no GPU)

Same image, CPU provider. Use a separate settings file so the real `.env` is untouched:

```bash
printf 'COMPOSE_FILE=docker-compose.yml\nPROVIDER=cpu\nMODEL=local-fast\nHOST_PORT=20301\n' > dev.env
docker compose --env-file dev.env up -d --build
```

Without the Docker image, from `mvp-echo-toolbar-server/`: `tests/contract/run_native.sh local-fast`
starts the server, waits for the model, runs the toolbar contract tests and stops it
(`LONG=1` adds the 10-minute clip, `KEYS=1` turns keys on).

## Old files

`bridge.py`, `adapters/`, `auth-proxy.py`, `ports.py`, `entrypoint.sh`, `Dockerfile.bridge`, `test_resilience.py` and
`usage.json` belong to the old two-container design. The new compose file does not use them. They stay until the new server
has passed its GPU tests, then BUILD-PLAN step 10 removes them. Per-key usage totals are gone: the server logs one line per request instead.
