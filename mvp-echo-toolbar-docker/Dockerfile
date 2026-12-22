# MVP-Echo speech-to-text server (GPU). Build context is the repo root: see docker-compose.yml.
# CUDA 12.8 + cuDNN 9 is what ONNX Runtime 1.28 inside the sherpa-onnx CUDA wheel needs.
FROM nvidia/cuda:12.8.1-cudnn-runtime-ubuntu24.04@sha256:ac55d124da4882b497f732d8dfd9a702d5447a5f29d08d56da6f64f0a1eb34bc

ENV DEBIAN_FRONTEND=noninteractive \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1

RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 python3-venv ffmpeg ca-certificates \
 && rm -rf /var/lib/apt/lists/*

RUN python3 -m venv /opt/venv
ENV PATH="/opt/venv/bin:${PATH}"

# Dependencies first, so code edits do not re-download the 460 MB CUDA wheel.
COPY mvp-echo-toolbar-server/requirements.txt /tmp/requirements.txt
RUN pip install -r /tmp/requirements.txt -f https://k2-fsa.github.io/sherpa/onnx/cuda.html

COPY mvp-echo-toolbar-server/ /app/
# The model list comes from the toolbar's registry: one copy, read at run time.
COPY mvp-echo-toolbar/app/stt/model-registry.json /app/model-registry.json

ENV MODEL_DIR=/models \
    REGISTRY_PATH=/app/model-registry.json \
    OVERLAY_PATH=/app/server-models.json \
    KEYS_FILE=/keys/api-keys.json \
    PORT=8000

# The base image ships an unprivileged "ubuntu" user (uid 1000). /models is created
# and owned by it, so a fresh named volume mounted there is writable.
RUN mkdir -p /models /keys && chown -R ubuntu:ubuntu /models /app
USER ubuntu
WORKDIR /app
EXPOSE 8000

# Loading a big model on first start can take minutes; the start period covers it.
# /health answers 200 even when the model failed to load, so the check reads "status".
HEALTHCHECK --interval=30s --timeout=5s --start-period=300s --retries=3 \
  CMD python -c "import json,os,sys,urllib.request as u; sys.exit(0 if json.load(u.urlopen('http://127.0.0.1:'+os.environ.get('PORT','8000')+'/health',timeout=4)).get('status')=='ok' else 1)"

CMD ["python", "-m", "echo_server"]
