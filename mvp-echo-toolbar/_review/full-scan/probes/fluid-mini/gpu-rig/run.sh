#!/bin/bash
# usage: run.sh <gpu|wasm> [clips]  -> RESULT line. SwiftShader software adapter only.
HERE=$(cd "$(dirname "$0")" && pwd); REPO=$(cd "$HERE/../../../../.." && pwd)
export CACHE=$HOME/.cache/mvp-echo-probes/fluid-mini ORT_DIR=$HOME/.cache/mvp-echo-probes/ort-ab/ort/1.30.0/package/dist ORT_BUNDLE=ort.webgpu.bundle.min.mjs ARM_LABEL=1.30.0 MODE=$1 CLIPS=${2:-ref,silence}
timeout 3400 $REPO/node_modules/electron/dist/electron --no-sandbox --disable-gpu-sandbox --ozone-platform=headless --enable-unsafe-webgpu --use-webgpu-adapter=swiftshader --use-angle=swiftshader $HERE/main.js 2>&1 | /usr/bin/grep '^RESULT'
