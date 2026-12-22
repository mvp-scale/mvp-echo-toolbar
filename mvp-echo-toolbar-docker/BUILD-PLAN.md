# Build plan: one STT server for the toolbar (Docker first, Colab later)

Supersedes the step lists in `ALIGNMENT-PLAN.md` (Docker and Colab). The toolbar does not change.
Tags: **[V]** verified (source named), **[U]** unknown until a run, **[R]** reported by a helper on 22 Dec 2026 and not re-run by the planner. MM3 checks: see the end.

## Finish plan (22 Dec 2026): this machine becomes the toolbar's home

Steps 0 to 7 are done (results under "Steps"). Left to do: seven server defects, safer Docker defaults, the model choice, the clean-up, Colab.
Rules for everyone:
- Nothing is committed or pushed until the owner says so.
- Never `docker compose down -v`. Use `stop` and `up`. Delete only the model folders named in part 2e, and only after the owner has picked the winner.
- Leave other projects' containers alone (`mvp-asr-lab-*`, `rda-ui-1`, `bi-detect-local`).
- Helpers do not need MM3 for these packages. The captain replays MM3-0011 after the first commit (see "MM3").

### 1. Work packages
**Step 0, captain, before anyone starts**: in `mvp-echo-toolbar-server/` run
`python3 -m venv .venv && .venv/bin/pip install -r requirements-dev.txt -f https://k2-fsa.github.io/sherpa/onnx/cuda.html`.
Today's baseline without sherpa installed: `pytest -m "not real"` gives 88 passed, 1 failed (the defect 7 test) [V].

**A to E run in parallel; each file has one owner.** Names they share, fixed here: `decode_audio_file(path, max_seconds=None)`; settings `MAX_UPLOAD_MB`, `MAX_AUDIO_S`, `HOST_BIND`. Each helper runs only its own test files. Paths in A, B, C and E are inside `mvp-echo-toolbar-server/`.

**A. Downloads and the model list (S3).** Files: `echo_server/fetch.py`, `tests/test_fetch.py`, `server-models.json`, `tests/test_registry.py`.
- Defect 1 (`fetch.py:107-123`): after the read loop, when `nbytes` is known and fewer bytes arrived, raise `EOFError`. The handler that is already there retries, and the next try resumes with `Range`. Today the short file reaches `_check`, which deletes it and gives up [V: `read(n)` returns nothing on an early close in Python 3.12 and 3.13].
- Defect 3 (`fetch.py:90`): `have > nbytes` becomes `have >= nbytes`, so a complete `.part` is fetched again and is never asked for `bytes=N-` (HTTP 416).
- Add variant `fp16` under `models.local-parakeet-v2.variants` in the overlay. Archive `https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-fp16.tar.bz2`, `bytes` 1120982957 [V GitHub], `sha256` `37f67a1a6c942dae27d345ee395fbd19e25ee48996faf70fca25779026054cf0` [R: GitHub publishes no digest for this file, so this hash is from today's download], `root` = the archive name without `.tar.bz2`, `files`: `encoder.fp16.onnx` (`--encoder`), `decoder.fp16.onnx` (`--decoder`), `joiner.fp16.onnx` (`--joiner`), `tokens.txt` (`--tokens`). No `defaultVariant`: int8 stays the default until the owner picks.
- Done when `pytest tests/test_fetch.py tests/test_registry.py` passes with three new tests: a body cut short once is retried, the second call carries `Range`, and the file verifies; a full-size `.part` sends no `Range`; `MODEL=local-parakeet-v2 VARIANT=fp16` resolves to that archive and four files, while no `VARIANT` still gives int8.

**B. Audio and engine (S3).** Files: `echo_server/audio.py`, `tests/test_audio.py`, `echo_server/engines/sherpa.py`, `tests/test_engine_sherpa.py`.
- Defect 4, ffmpeg half (`audio.py:31`): `decode_audio_file(path, max_seconds=None)`. Always pass `timeout=60` to `subprocess.run`; a timeout becomes `AudioDecodeError`. With `max_seconds`, add the output option `-t <max_seconds + 1>` (an option, not a filter) and raise `AudioDecodeError` ("the audio is longer than the N s limit") when more than `max_seconds` came back. Both already map to HTTP 400, which the toolbar does not retry.
- `<unk>`: the fp16 files put the literal text `<unk>` into real-speech transcripts [V `/tmp/tmp.Wdja0Mq351/q3.out`]. In `_result`, skip tokens that are `<unk>`, remove `<unk>` from the text, then collapse double spaces.
- Defect 7: `pytest.importorskip("sherpa_onnx")` as the first line of `test_load_missing_file_is_a_model_error`.
- Done when `pytest tests/test_audio.py tests/test_engine_sherpa.py -m "not real"` passes with new tests: a clip longer than `max_seconds` is refused; a `subprocess.TimeoutExpired` becomes `AudioDecodeError`; a fake stream whose tokens include `<unk>` gives clean text and clean words.

**C. HTTP app (S3).** Files: `echo_server/app.py`, `echo_server/config.py`, `tests/test_app.py`, `tests/test_config.py`.
- Defect 4, upload half (`app.py:216-229`): `Config.max_upload_mb` (`MAX_UPLOAD_MB`, default 200) and `Config.max_audio_s` (`MAX_AUDIO_S`, default 1800; the toolbar stops recording at 600 s [V `CaptureApp.tsx:46`]). Before `request.form()`, a `Content-Length` above the limit is answered 413 with `{"error": ...}`. Call `decode_audio_file(path, max_seconds=cfg.max_audio_s)`.
- Defect 6 (`app.py:268-270`): inside `except Exception`, when `job.cancelled.is_set()`, answer 499 and log one info line. No traceback, no 500.
- Defect 2 (`app.py:109-112,151`): no change here (owner decision 2). The server stays up, `/health` stays HTTP 200 with `degraded` and the reason, and package D makes Docker show the container as unhealthy.
- Done when `pytest tests/test_app.py tests/test_config.py` passes with new tests: 413 for a body over a 1 MB limit, and no `echo-*.audio` file left; the fake decoder receives `max_seconds`; a hang-up while `transcribe_long` runs (the fake waits for `should_stop()`, then raises `Cancelled`) logs no error; the two settings parse and refuse bad values.

**D. Docker (S3).** Files: everything in `mvp-echo-toolbar-docker/` except this plan, `research/` and `keys/`; plus `requirements.txt` and `requirements-dev.txt` in the server folder.
- `Dockerfile`: `FROM nvidia/cuda:12.8.1-cudnn-runtime-ubuntu24.04@sha256:ac55d124da4882b497f732d8dfd9a702d5447a5f29d08d56da6f64f0a1eb34bc` [V registry, 22 Dec]. The health command exits 0 only when `status` is `ok`: `python -c "import json,os,sys,urllib.request as u; sys.exit(0 if json.load(u.urlopen('http://127.0.0.1:'+os.environ.get('PORT','8000')+'/health',timeout=4)).get('status')=='ok' else 1)"`. Keep the timings.
- `docker-compose.yml`: ports `"${HOST_BIND:-127.0.0.1}:${HOST_PORT:-20300}:8000"`; `tmpfs: ["/tmp:size=2g"]` (defect 5: uploads die with the container); pass `MAX_UPLOAD_MB: ${MAX_UPLOAD_MB:-200}` and `MAX_AUDIO_S: ${MAX_AUDIO_S:-1800}` [V `docker compose config` accepts this].
- `.env.example`: `HOST_BIND=127.0.0.1`, with the note "0.0.0.0 only after keys/api-keys.json exists", and the two limits. `.gitignore`: add `*.env` (`.env.example` does not match that pattern, so no exception is needed).
- `requirements.txt`: `fastapi==0.168.4`, `uvicorn==0.58.0`, `python-multipart==0.0.37`, `numpy==2.5.5`, `onnx==1.24.0` (each has builds for Python 3.12 and 3.13 [V PyPI]); the sherpa line stays. `requirements-dev.txt`: `pytest==9.2.0`, `pytest-timeout==2.4.0`, `httpx==0.29.0` (the set the 88 tests passed on today).
- Step 10: `git rm bridge.py ports.py entrypoint.sh Dockerfile.bridge auth-proxy.py test_resilience.py usage.json api-keys.example.json` and `git rm -r adapters/`. They are named only by each other, by docs and by `_review/` notes [V git grep]; the last file is a byte copy of `keys/api-keys.example.json`. README: remove "Old files", add the bind rule and the limits. One line at the top of `ALIGNMENT-PLAN.md` pointing here.
- Done when `docker compose config` is clean, `docker compose build` passes, and this shows `unhealthy` within 30 s: `docker run -d --name echo-hc-test --health-start-period=5s --health-interval=5s --health-retries=1 -e MODEL=no-such-model mvp-echo-toolbar-server:latest`, then `docker inspect -f '{{.State.Health.Status}}' echo-hc-test`, then `docker rm -f echo-hc-test`.

**E. Real-speech scorer (H1).** File: new `tests/contract/real_speech.py`, standard library only; import `post_audio` and `words` from `long_clip.py` beside it. This is the one new script.
- Options: `--url --key --clips DIR --refs FILE --label TEXT --out FILE`. For each `NAME.wav` in the clips folder with an entry in the refs file: POST it, then compare `words(refs[NAME]["verbatim"])` with `words(text)`.
- `score(ref, hyp)` returns `(sub, dele, ins, longest_deletion_run)` from an edit-distance table with a backtrace. A clip is **collapsed** when 6 or more reference words in a row are deleted. Also count the literal `<unk>` in the raw text.
- Print one summary line and the four worst clips. Append one JSON line to `--out`: label, the `/health` `model_id`, `variant` and `provider`, clips, words, sub, del, ins, wer (percent, two decimals), collapsed, unk, seconds. It measures; it exits 1 only when a request fails.
- It is a port of `align` in `/tmp/tmp.Wdja0Mq351/diag.py` and of `real.py` there. That folder is temporary; the rules above are complete without it.
- Done when `score("a b c d e f g h".split(), "a h".split()) == (0, 6, 0, 6)`, and a run against `node tests/contract/stub-server.mjs` writes one JSON line. In the model run, Redux on cuda should come out near 2.80 %, 0 collapsed, 14,190 words [V `all.out`].

**Gate 1, captain (S3), after A to E**: install the pinned requirements into `.venv` again; `pytest -m "not real"` all green; `docker compose build`. Show the owner the diff and commit only on their word. Then part 2, then part 3.

**F. Colab (S3). Waits for** the gate 1 commit to be pushed (it needs that commit id; check first that the repo tarball downloads without a login [U]) **and for owner decision 4.** Files: `mvp-echo-toolbar-colab/`: rewrite the notebook and README, delete `server.py`, one line atop its `ALIGNMENT-PLAN.md`. Cells, in order:
1. Text: what this is; the Colab rule quoted in decision 4; "a demo you watch, not a backup".
2. `!nvidia-smi`, `!python --version`, `!ffmpeg -version | head -1`.
3. Download `https://github.com/mvp-scale/mvp-echo-toolbar/archive/<commit id>.tar.gz`; unpack only `mvp-echo-toolbar-server/`, `mvp-echo-toolbar/app/stt/model-registry.json` and `mvp-echo-toolbar/test/fixtures/wine-ref/` into `/content/echo`.
4. `pip install -q --target /content/echo/pydeps -r requirements.txt -f https://k2-fsa.github.io/sherpa/onnx/cuda.html nvidia-cuda-runtime-cu12==12.8.90 nvidia-cublas-cu12==12.8.4.1 nvidia-curand-cu12==10.3.9.90 nvidia-cudnn-cu12==9.10.2.21`. `--target` leaves Colab's own packages alone. The sherpa CUDA library links `libcublas`, `libcublasLt`, `libcurand` and `libcudart` [V `readelf` on the Python 3.13 wheel] and loads cuDNN 9 at run time; these four packages supply them [R: tried on this box under Python 3.13, not on Colab].
5. A random key per session (`secrets.token_urlsafe(24)`) written to `/content/echo/keys/api-keys.json`.
6. Start `python -m echo_server` from the server folder with `PYTHONPATH=/content/echo/pydeps`, `LD_LIBRARY_PATH` = the four `pydeps/nvidia/*/lib` folders, `PROVIDER=cuda`, `HOST=127.0.0.1`, `PORT=8000`, `MODEL_DIR=/content/models`, `REGISTRY_PATH`, `KEYS_FILE`, and the winner's `MODEL` and `VARIANT`. Send its output to `/content/echo-server.log`. Wait for `/health` to say `ok`; on failure print the end of the log.
7. cloudflared `2026.12.2` from `https://github.com/cloudflare/cloudflared/releases/download/2026.12.2/cloudflared-linux-amd64`; stop unless its sha256 is `758796d8fdea3c095a6899865e50a7a80b99d12d63a6e0e881ac14dcb1da51c2` [V GitHub digest and release notes]. Then `cloudflared tunnel --url http://127.0.0.1:8000 --no-autoupdate`; print the URL and the key.
8. POST `ref.wav` with the key and show the text.
- No ngrok, no keep-alive cell, no `SK-COLAB-COMMUNITY`.
- Done when the notebook is valid JSON, and steps 3 to 6 and 8 pass on this box in a scratch folder under Python 3.13 (`uv run --python 3.13`) on a spare port. Then a person runs it on a real T4 and reports the Python version, the `/health` reply and the `ref.wav` text. The Colab runtime itself (Python 3.13, CUDA 13 only) is [R] until that run.

### 2. The model run (captain, after gate 1; one model on the GPU at a time)
```bash
cd mvp-echo-toolbar-docker
LAB=/home/corey/projects/mvp-asr-lab/fixtures/real       # 45 clips in $LAB/long, their texts in $LAB/refs-long.json
U=http://127.0.0.1:20300
[ -f .env ] || cp .env.example .env                       # HOST_BIND stays 127.0.0.1 during the run
[ -f keys/api-keys.json ] || (umask 077; python3 -c "import json,secrets; print(json.dumps({'keys':[{'key':secrets.token_urlsafe(32),'name':'toolbar','active':True}]}))" > keys/api-keys.json)
KEY=$(python3 -c "import json; print(json.load(open('keys/api-keys.json'))['keys'][0]['key'])")
docker compose build
# a. Download five at once. Every line must end "stamp ok" and xargs must exit 0.
printf '%s\n' local-parakeet-v2 local-parakeet-redux local-fluid-speech-pro local-fast local-phonon-2.5-en |
  xargs -P 5 -I{} docker compose run --rm --no-deps -T -e VARIANT= echo-server python -m echo_server.fetch {}
# b. Test one at a time: toolbar contract, the 10-minute clip (for the record only), the 45 real clips.
one() {   # one <model> [variant]
  MODEL=$1 VARIANT=${2:-} docker compose up -d --wait --wait-timeout 600 || { echo "LOAD FAILED: $*"; return 1; }
  curl -s $U/health; echo
  ( cd ../mvp-echo-toolbar-server
    ECHO_SERVER_URL=$U ECHO_API_KEY=$KEY ECHO_KEYS_ENFORCED=1 ECHO_MODEL=$1 node --test tests/contract/contract.test.mjs
    python3 tests/contract/long_clip.py --url $U --key "$KEY" --model $1 --max-wer 100
    python3 tests/contract/real_speech.py --url $U --key "$KEY" --clips $LAB/long --refs $LAB/refs-long.json \
      --label "$1 ${2:-default}" --out .cache/model-run.jsonl )
}
for m in local-parakeet-v2 local-parakeet-redux local-fluid-speech-pro local-fast local-phonon-2.5-en; do one $m; done
# v2 fp16 goes last: it lands in the same folder as v2 int8 and replaces its stamp (fetch.py:246).
docker compose run --rm --no-deps -T -e VARIANT=fp16 echo-server python -m echo_server.fetch local-parakeet-v2
one local-parakeet-v2 fp16
docker compose stop
cat ../mvp-echo-toolbar-server/.cache/model-run.jsonl      # c. Score: one line per model
```
- On this box the five default sets are already in the `mvp-echo-models` volume (4.8 GB) [V], so step a is quick here. On a new box it downloads them, five at once. The fp16 download (1.1 GB) is new.
- The clips: 45 files, 161 MB, 5,257 s, 14,190 words, cut from LibriSpeech test-clean (CC BY 4.0) by the lab's `bench/build_long.py` [V]. The licence is fine; the size is not, and `*.wav` is git-ignored. They stay in the lab project and never enter this repo. They are read speech, so part 3 also asks for real dictation.
- **d. Choose.** (1) Out: a model that does not load or fails a contract test. (2) Fewest collapsed clips. (3) Lowest WER on the 45 clips; scores less than 0.3 points apart are a tie (planner's estimate of the noise on 14,190 words). (4) In a tie, the fewest seconds for the 45 clips. The 10-minute clip never decides. The captain puts the table under "Steps" and asks the owner.
- **Result, 22 Dec, RTX 3090, 45 real clips, keys on (all six passed the 9 contract tests):**

| Model | WER | Collapsed clips | Seconds |
|---|---|---|---|
| **v2 fp16** | **2.06 %** | **0** | **36** |
| v2 int8 | 2.63 % | 1 | 268 |
| Redux | 2.78 % | 0 | 280 |
| local-fast | 3.33 % | 0 | 77 |
| Fluid Pro | 4.81 % | 7 | 30 |
| Phonon | 9.40 % | 18 | 38 |

  v2 fp16 runs now. The owner is still trying models, so nothing is deleted yet. Acceptance 2, 3, 5, 6 and 7 passed.
  Found by the owner's test: `/v1/models` sent a `local-` id, which the toolbar runs on the PC. It now sends `server-...`, and the contract test checks the toolbar's own routing.
- **e. Clean up, only after the owner's yes.** `W` = the winner's id, `WV` = its variant (empty for the default):
```bash
for m in local-parakeet-v2 local-parakeet-redux local-fluid-speech-pro local-fast local-phonon-2.5-en; do
  [ "$m" = "$W" ] && [ "$m" != local-parakeet-v2 ] && continue   # the v2 folder holds two variants: always fetch it again, clean
  docker compose run --rm --no-deps -T echo-server rm -rf "/models/$m" "/models/.$m.lock"
done
[ "$W" = local-parakeet-v2 ] && docker compose run --rm --no-deps -T -e VARIANT=$WV echo-server python -m echo_server.fetch $W
# write MODEL=$W and VARIANT=$WV into .env and into .env.example, then:
docker compose up -d --wait
docker compose run --rm --no-deps -T echo-server sh -c 'ls -A /models; du -sh /models'   # only $W and .$W.lock
```

### 3. Acceptance: "this machine is the toolbar's home"
1. Fresh rebuild: `docker compose build --no-cache && docker compose up -d --wait`. `/health` says `"status":"ok"`, the winner's `model_id` and `variant`, `"provider":"cuda"`.
2. Restart: `docker compose restart && docker compose up -d --wait`. Healthy again, and the log says "already on disk and verified (stamp)": no download.
3. Keys: the contract tests with `ECHO_KEYS_ENFORCED=1` give 9 passed, 0 skipped. `curl -s -o /dev/null -w '%{http_code}' $U/v1/models` prints 401, and 200 with `-H "Authorization: Bearer $KEY"`.
4. One model on disk: the `ls -A /models` line from 2e shows only the winner's folder and its lock file.
5. No temp audio: send the 10-minute clip in the background, `docker compose kill` two seconds later, `docker compose up -d --wait`; then `docker compose exec -T echo-server ls -A /tmp` prints nothing.
6. Limits: `head -c 210000000 /dev/zero | curl -s -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $KEY" -F file=@- $U/v1/audio/transcriptions` prints 413.
7. LAN: with the key file in place set `HOST_BIND=0.0.0.0` in `.env`, then `docker compose up -d --wait`. `ss -ltn | grep 20300` shows `0.0.0.0:20300`; `curl http://192.168.1.169:20300/health` answers; `/v1/models` without the key gives 401.
8. **Owner**: in the toolbar on the Windows PC set the server to `http://192.168.1.169:20300` (over Tailscale: `http://100.86.55.54:20300`), paste the key, press Test Connection, then dictate one sentence and one recording longer than two minutes. Both come back right.
9. **Owner, optional**: reboot this machine once. Within five minutes `docker ps` shows the server `healthy` with nobody logged in.
10. The captain writes the results under "Steps", marks steps 8 and 10, and asks the owner for the final commit.

### 4. Owner decisions
1. **The winner**, before any model data is deleted. Recommendation: the model that rule 2d names. Today's numbers point to Parakeet v2 fp16 (0 collapsed clips, 36 s, 2.99 % with `<unk>` still counted); Redux int8 is next (2.80 %, 0 collapsed, 251 s).
2. **A model that cannot be loaded**: stay up and say why (recommended), or exit and let Docker restart. GPU trouble already exits and is retried (`app.py:142-149`). The other causes are a wrong setting or a bad download, and a restart loop would download the archive again every time. MM3-0012 leans the same way (0.65) but is not decisive.
3. **Who can reach it**: `HOST_BIND=0.0.0.0` with the key file, which covers the LAN and Tailscale (recommended), or the Tailscale address only.
4. **Colab**: Colab's FAQ disallows "connecting to remote proxies" and "web service offerings not related to interactive compute" on **all** managed runtimes, paid ones too [V FAQ, 22 Dec]. Recommendation: build package F last, as a demo a person watches, with that sentence at the top; never call it a backup. The other choice is to retire the notebook.
5. **Host**: do the one reboot test (recommended). Add a `docker.service` drop-in only if that test fails.

### 5. Rejected, and why
- A separate fetch service or compose profile: `docker compose run ... python -m echo_server.fetch` already does it.
- A script that drives the whole model run: it is the commands in part 2; only the scorer needed code.
- Exit on a failed load, or a retry loop inside the server: see decision 2.
- A server check that refuses `0.0.0.0` without keys: the server cannot see the host binding; the default, the note and acceptance 7 cover it.
- A lock file for indirect Python packages: the five direct pins and the tested image are enough; revisit if a rebuild ever breaks.
- One folder per variant, or pruning inside `fetch.py`: one clean re-fetch of the winner (2e) solves it with no code.
- A health-check module, an autoheal container, metrics, per-key usage totals: nothing today's evidence asks for.
- A byte counter for uploads with no `Content-Length`: the 2 GB `/tmp` cap is the backstop on a keyed server.
- A new long-audio bar or chunk-size change: 15 s and 20 s chunks gave mixed results [V `q3.out`]; the bar is now real speech.
- TensorRT, batch above 1, non-sherpa engines (step 9): no evidence they are needed to finish.
- The 45 clips, or the LibriSpeech archive, in git: 161 MB and 347 MB.
- Keeping the hole sweep, the profiler, the operator count and the TypeScript replay as tests: one-off diagnosis; their findings are under "Steps".
- ngrok, a keep-alive cell and a shared key in Colab; a reverse proxy or TLS in front of the home server (LAN plus key, and Tailscale already encrypts).
- A `docker.service` drop-in before a reboot has shown a need.

## Bottom line
- One Python server, `mvp-echo-toolbar-server/`, used by Docker now and Colab later.
- It loads **one model at start-up**, chosen by `MODEL=<registry id>` in `.env`. No live switching.
- Engine: the **sherpa-onnx 2.0.4 Python package (CUDA 12 wheel)** in process. The C++ websocket subprocess goes.
- Model files, sizes and checksums come from the toolbar's `model-registry.json`, read at run time.
- Same code and same image run with `PROVIDER=cpu` on a box with no GPU. GPU-only steps are marked **[GPU]**.
- **Status, 22 Dec 2026**: steps 0 to 7 are done. The GPU box is now this machine (Ubuntu 24.04, RTX 3090, driver 595.112.07, Docker 29.6) and it is the server's permanent home. What is left is in "Finish plan" above.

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
| `HOST_BIND` | `127.0.0.1` | compose only; host address the port is published on. `0.0.0.0` only with a key file (finish plan, package D) |
| `MAX_UPLOAD_MB` / `MAX_AUDIO_S` | `200` / `1800` | larger uploads get 413, longer audio gets 400 (finish plan, packages B and C) |
| `HF_TOKEN` | empty | optional |

`.env.example` (GPU box): `COMPOSE_FILE=docker-compose.yml:docker-compose.gpu.yml`, `PROVIDER=cuda`.
Dev box `.env`: `COMPOSE_FILE=docker-compose.yml`, `PROVIDER=cpu`. Compose reads `COMPOSE_FILE` from `.env` [V Docker docs, envvars].
So `docker compose up -d` is the only command on both boxes. The GPU file adds the nvidia device
reservation with `device_ids: ["${GPU_DEVICE}"]`. A second 3090 = a second project:
`docker compose -p echo-gpu1 --env-file gpu1.env up -d` (own `HOST_PORT`, `GPU_DEVICE`, maybe another `MODEL`).
The model volume gets a fixed `name: mvp-echo-models` so both projects share downloads (a file lock guards each model folder).

## Endpoints (the toolbar contract)
- `GET /health`, never needs a key: `{"status":"ok"|"loading"|"degraded","engine":{"state":"downloading"|"loading"|"loaded"|"failed","model_id","variant","provider"}}`. The toolbar reads both shapes [V remote-adapter.js:299-311].
- `GET /v1/models`: `{"object":"list","data":[{"id":"server-" + <MODEL without "local-">,"label":<row short>,"group":"gpu","active":true}]}`. The toolbar maps id, label, group, active [V remote-adapter.js:403-408].
- `POST /v1/audio/transcriptions`, multipart `file`, `model`, `response_format`, `language`. Any `model` value is accepted; the loaded model answers. `verbose_json` -> `{"text","language","duration","model"}`; `json` -> `{"text"}`; `text` -> plain.
- `POST /v1/models/switch`: **no route**. FastAPI answers 404 `{"detail":"Not Found"}`; the toolbar reads that as "unsupported" [V remote-adapter.js:365].
- Status codes. The toolbar retries 500-504 twice, and network errors with type `system` [V remote-adapter.js:528-559]. So:
  400 for audio ffmpeg cannot read (a retry would not help). 503 while loading or when the queue is full (a retry helps).
  500 only for an engine fault. No server deadline: the toolbar's own 120 s timeout ends a slow call, and it does not retry that.
  Added by the finish plan: 413 for an upload over `MAX_UPLOAD_MB`; 400 for audio over `MAX_AUDIO_S` or an ffmpeg run over 60 s; 499, not 500, when the client hangs up mid-decode.
- A model that fails to load: the server stays up, `/health` stays HTTP 200 with `status: degraded` and the reason, and the Docker health check reports unhealthy (owner decision 2).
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
- CPU evidence for four rows: WER 0 on `ref.wav` with sherpa 2.0.4 [V registry `evidence`]. On CUDA: all five load on the 3090 and pass the contract tests [R, step 7].
- Extra variant from the finish plan: `local-parakeet-v2` / `fp16` (k2 archive, 1,120,982,957 B), set with `VARIANT=fp16`. A model's folder is named by its id only (`fetch.py:246`), so two variants of one model share a folder and the last one fetched owns the stamp.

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
- `keys/.gitignore` ignores `*.json` except the example. Corrected 22 Dec: this machine is a fresh clone and has no old `api-keys.json` to move [V]; the model run in the finish plan creates `keys/api-keys.json` with one random key.
- `auth-proxy.py` and `usage.json` go. Usage becomes one log line per request (key name, audio seconds). Reversible decision.

## Steps (each runs here on CPU unless marked [GPU])
| # | Step | Lane | Test that must pass |
|---|---|---|---|
| 0 **done** | Scaffold, `types.py`, `config.py` (the seam and spec types above) | captain | `python -m echo_server --print-config` shows the resolved config; pytest collects |
| 1 **done** | Registry resolver + fetcher + overlay | A | unit: fake HTTP; bad sha256 refused; `./` names; sidecars placed; stamp reused. Real: fetch `local-fast` and `local-parakeet-v2` here |
| 2 **done** | Sherpa engine, ffmpeg decode, long-audio port | B | `ref.wav` WER 0 vs `ref.txt` for local-fast and v2 (PyPI CPU wheel 2.0.4); pytest port of `test/recorded-long.test.mjs` cases |
| 3 **done** | HTTP app, keys, queue | C | fake engine: all routes; switch -> 404 `{"detail":"Not Found"}`; keys off / on / broken file; `/health` open; queue full -> 503; gone client skipped |
| 4 **done** | Contract on a native CPU run | D | Node test drives the real `RemoteAdapter` (with `testkit/electron-stub`, as `test/remote-bounded.test.js` does) at the server: `ref.wav` and a `.webm` made from it, WER 0; `listModels` = 1 active; health `loaded`; `switchModel` -> `unsupported`; wrong key -> 401. Then `scripts/eval-models.mjs` with a transcriber that POSTs to the server |
| 5 **done** | Image + compose, CPU | D | `docker compose up -d` here with `PROVIDER=cpu`, the **CUDA wheel** inside; step 4 tests against the container |
| 6 **done** | The other three sherpa models on CPU (Redux, Fluid Pro, Phonon with conversion) | A then B | each: `ref.wav` WER 0 (registry evidence; Phonon has none, same bar); 10-min clip (below) WER <= 2 %, time recorded |
| 7 **done** | **[GPU]** 3090 deploy, sherpa five | captain on the GPU box | steps 4-6 tests with `PROVIDER=cuda`; `/health` says `cuda`; 10-min clip < 120 s per model (expect far less) |
| 8 **part done; the rest is finish plan part 2** | **[GPU]** A/B: int8 vs float per model; batch 1 vs 8 | captain | per model: load ms, warm rtf, 10-min seconds, WER, VRAM. Defaults move into the overlay only on lower-or-equal WER |
| 9 **later, not part of finishing** | Non-sherpa engines into the seam (`NON-SHERPA-GPU.md`) | new lane later | same tests per model; CPU first where the engine allows |
| 10 **finish plan, package D** | Retire old files | D | after step 5: delete `bridge.py`, `ports.py`, `adapters/`, `entrypoint.sh`, `Dockerfile.bridge`, `auth-proxy.py`, `test_resilience.py`, `usage.json`; rewrite README; one line atop `ALIGNMENT-PLAN.md` pointing here |
| 11 **finish plan, package F** | Colab (later, second) | later | notebook cell 9 fetches `mvp-echo-toolbar-server/` and the registry at a pinned commit instead of writing an inline copy; T4; quick tunnel |

**10-min clip**: built here by a script in `tests/contract/` from `ref.wav` repeated with 0.5 s gaps to 600 s; the reference is
`ref.txt` repeated. The lab's real canary `lsc-000.wav` lives only in `/tmp` [V], so it is not the bar.
**Pass bar** (from the brief): the toolbar client works; server WER <= registry WER on the same audio; 10-min recording < 120 s on GPU.
**Corrected 22 Dec**: the 10-minute clip is one sentence repeated 84 times. It exaggerates one fault (a window that returns nothing for part of its audio), so its 2 % line is no longer a bar and it never picks the model. The bar for choosing is real speech: the lab's 45 LibriSpeech clips (finish plan, part 2).

### Results so far (22 Dec 2026, RTX 3090)
- Steps 0 to 6 are built [R]. Checked today by the planner: the unit tests give 88 passed and 1 failed without sherpa installed (defect 7); the image `mvp-echo-toolbar-server:latest` exists (9.4 GB); the `mvp-echo-models` volume holds 4.8 GB [V].
- Step 7 [R]: all five models load on cuda, and each passes the toolbar contract tests (8 passed, 1 skipped because keys were off).

| Model on cuda | 10-min clip: WER, time [R] | 45 real clips: WER | Collapsed clips | Time for the 45 |
|---|---|---|---|---|
| `local-parakeet-v2` int8 | 3.3 %, 25 s (over the old 2 % line) | 2.97 % | 1 | 243 s |
| `local-parakeet-v2` fp16 (loaded directly, not through `fetch.py`) | 1.3 %, 2.4 s [V] | 2.99 %, `<unk>` counted | 0 | 36 s |
| `local-parakeet-redux` int8 | 0.2 %, 25 s | 2.80 % | 0 | 251 s |
| `local-fluid-speech-pro` int8 | 1.9 %, 3 s | 4.81 % | 7 | 27 s |
| `local-fast` int8 | 0.7 %, 7 s | not run | | |
| `local-phonon-2.5-en` fp32 | 4.8 %, 4 s (over the old 2 % line) | not run | | |
| `local-parakeet-v2` int8 on **cpu**, for comparison | | 2.44 % | 0 | 265 s |

- The real-clip numbers are [V] from `/tmp/tmp.Wdja0Mq351/all.out` (direct engine calls, 14,190 words). A collapsed clip has 6 or more reference words deleted in a row.
- The fp16 figure "2.4 % once `<unk>` is removed" is [R] only: the run that would show it left an empty `q4.out`. The model run measures it again after package B removes `<unk>`.
- Diagnosis [R]: v2 int8 sometimes returns nothing for part of a window (deletions only). It is not the long-audio port: a replay of the recorded window outputs through the toolbar's TypeScript gave the same text. It is not CUDA alone: the synthetic sweep shows holes with fp16 too [V `all.out`].
- Speed [V `all.out`]: Redux int8 takes 1.6 s per 34 s window on cuda, v2 fp16 0.1 s, Fluid Pro int8 0.14 s. So "int8 is slow on cuda" holds for v2 and Redux but not for Fluid Pro. The stated cause (ONNX Runtime has no CUDA kernel for the integer operators) is [R].
- Chunk size is not a fix [V `q3.out`]: fp16 with 20 s chunks scored 2.74 % on real speech but with 1 collapsed clip.
- The diagnosis scripts stay in `/tmp/tmp.Wdja0Mq351` and are not kept. Only the real-speech score moves into the repo, as `tests/contract/real_speech.py` (package E).

## Crew lanes (disjoint files, for a Sonnet captain)
These lanes built steps 0 to 7 and are finished. The packages for the remaining work, with their own file lists, are in "Finish plan", part 1.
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
   **Result, 22 Dec**: measured. v2 int8 on cuda is about 7 times slower than v2 fp16 on real speech (243 s against 36 s) and has one collapsed clip. Only the v2 fp16 archive goes into the overlay now; its sha256 is in finish plan package A (from our download, since GitHub publishes none). The 110M float, Fluid Pro, Phonon and Redux float variants are not needed to finish.
3. **Do the sherpa five load with the registry's flags?** v2, Redux, Fluid Pro, 110M: yes on CPU, WER 0 under sherpa 2.0.4 [V registry evidence].
   Fluid Pro needs `vocab.txt` as `--tokens` and its `.data` files beside the models [V row]. Phonon: no sherpa files in the registry; convert (above) [U].
   On CUDA: [U] for all five until step 7. **Result, 22 Dec**: all five load on cuda, Phonon after its conversion [R].
4. **Base image**: ORT 1.27-1.30 CUDA 12 builds "require CUDA 12.8 or newer" and cuDNN 9 [V ORT CUDA EP docs]. Today's `cuda:12.6.3` image is too old.
   Use `12.8.1-cudnn-runtime-ubuntu24.04` [V Docker Hub tag]. Host driver: CUDA 12.8 Update 1 wants Linux >= 570.124.06 [V NVIDIA CUDA release notes];
   the 3090 box's driver [U], check `nvidia-smi` first. A 3090 (Ampere, sm_86) is covered by CUDA 12.8 [V general NVIDIA support].
   **Result, 22 Dec**: the driver is 595.112.07, newer than needed [V `nvidia-smi`]. The tag is pinned by digest in finish plan package D.
5. **Colab tunnel**: Cloudflare now documents a **125 s** default Proxy Read Timeout before a 524 (page updated Jul 23, 2026), not 100 s
   [V developers.cloudflare.com/.../error-524/]. The toolbar gives up at 120 s first [V remote-adapter.js:118] and does not retry 524.
   Quick Tunnels: 200 in-flight requests, no SSE, no uptime promise [V developers.cloudflare.com/.../trycloudflare/].
   **Added 22 Dec**: Colab's FAQ lists "connecting to remote proxies" and "file hosting, media serving, or other web service offerings not related to interactive compute with Colab" under "disallowed from all managed Colab runtimes" [V research.google.com/colaboratory/faq.html]. That covers paid runtimes too, so Colab can be a watched demo at most (owner decision 4).

## Open risks
Status on 22 Dec is added to each line that has changed.
- **Urgent**: the P6 split scripts exist only in `/tmp/probe-scripts/split-*.py` [V]. Copy them into the repo before `/tmp` is cleared (lane A input). **Closed**: they are in `research/phonon-split/` and tracked [V `git ls-files`].
- The CUDA wheel on a box with no GPU: CPU should work (CUDA libraries load only for the CUDA provider) [U]; step 5 proves it. **Closed** [R, step 5].
- `PROVIDER=cuda` silently running on CPU would look like a slow server. Start-up refuses unless `ALLOW_CPU_FALLBACK=1`; `/health` shows the real provider.
- sherpa may load models from memory, so `.data` sidecars may need the working folder; `chdir` covers it [U on Python].
- fp16 archive input types under sherpa on CUDA [U]. Batched decode vs single decode parity [U] (toolbar has `scripts/batched-parity-probe.mjs`). **fp16: closed**, it loads and decodes on cuda by direct load [V `all.out`]; through `fetch.py` it is still [U] until the model run. Batch stays 1.
- ORT 1.28.2 (server) vs the toolbar's Windows sherpa build may differ slightly in output [U]; WER bars catch real drift.
- Two containers on one volume could race a download: a per-model `flock`.
- Old named volume `mvp-echo-toolbar-docker_mvp-models` is not reused; first start downloads again (482 MB for v2). **Closed**: this machine has no such volume, only `mvp-echo-models` [V `docker volume ls`].
- Colab T4 speed for a 10-min recording under 120 s [U].
- **New**: the Colab runtime (Python 3.13, CUDA 13 only) and the four CUDA 12 pip packages on a real T4 are [R] until a person runs the notebook there.
- **New**: a failed model load takes up to about 6.5 minutes to show as `unhealthy` (300 s start period plus three checks), so `up --wait` in the model run uses `--wait-timeout 600`.
- Dropping `usage.json` loses per-key totals; logs keep the raw data.

## MM3
- **MM3-0058** (loop, quick, 10 stories, 120 questions): **gate fail**. The scores are almost the same for every story
  (Q5 "rule backed by a source or test" about 0.2, Q11 "concrete enough" about 0.2, Q6 "could fail silently" about 0.67, route "none-fits").
  A loop reads no files, so it judged story names, not this text. Own reading: not evidence for or against the plan.
  Its one distinct signal: `deploy/int8-ab-on-gpu` is the riskiest (risk "high", p 0.51). That matches research answer 2; step 8 owns it.
- Earlier gaps cited from MM3-0056/0057 (via the brief). Not run: `drill` on any story, `class` on built code (nothing is built yet).
- The three runs above are in the ledger of the earlier dev box. This machine's ledger starts again, so the numbers below are lower.
- **MM3-0011** (class, quick, 22 Dec, on `fetch.py`, `app.py`, `audio.py`, `longaudio.py` as built): **gate fail**, route "fix the gaps first" (0.91).
  Clear: no upload size limit (0.06), no ffmpeg timeout (0.04), no duration limit (0.04); a loader failure does not end the process (0.07) and `/health` stays 200 (0.23).
  Unsure: the three download questions (0.57 to 0.68) and whether `Cancelled` avoids the 500 path (0.49). Defects 1, 3 and 6 therefore rest on the planner's own reading of the code and of Python's `http/client.py`, not on MM3.
- **MM3-0012** (class, quick, 22 Dec, "stay up with a degraded health report after a failed load"): **split**. Stay up is the top answer (0.65, under the 0.70 line);
  an exit would be restarted by compose (0.77) with no cap (0.74). Own reading: it supports asking the owner (decision 2), with "stay up" as the recommendation.
- Not run: a `loop` on the finish plan (MM3-0058 showed a loop judges story names, not the text). Checks done without MM3: the unit-test run, `docker compose config`, a Dockerfile lint, the registry digest lookup, PyPI and GitHub lookups, `readelf` on the sherpa wheel.
- Next, for the captain after the gate 1 commit (read `mm3 agent replay` first): `mm3 replay` of MM3-0011 with `before: f9eaa87` and `after:` the new commit. The upload and reporting groups should clear, except the two questions decision 2 leaves as they are.
- Not checked: Context7 was unavailable on 22 Dec (key and quota errors), so Docker and FastAPI facts in the finish plan come from the Docker reference page, local `docker` commands and the code, not from Context7.
