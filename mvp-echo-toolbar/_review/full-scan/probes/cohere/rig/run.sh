#!/bin/bash
# usage: run.sh <gpu|wasm> [clips]  -> one RESULT line. SwiftShader (software WebGPU): NOT a Windows GPU, and no shader-f16.
HERE=$(cd "$(dirname "$0")" && pwd); REPO=$(cd "$HERE/../../../../.." && pwd)
export WORK=${WORK:-$HOME/.cache/mvp-echo-probes/ort-ab} COHERE_DIR=${COHERE_DIR:-/tmp/lane-e/cohere}
export ORT_DIR=$WORK/ort/1.30.0/package/dist ORT_BUNDLE=ort.webgpu.bundle.min.mjs ARM_LABEL=1.30.0 ROW=cohere MODE=$1 CLIPS=${2:-ref,silence}
cd $HERE && timeout 3000 $REPO/node_modules/electron/dist/electron --no-sandbox --disable-gpu-sandbox --ozone-platform=headless --enable-unsafe-webgpu --use-webgpu-adapter=swiftshader --use-angle=swiftshader $HERE/main.js 2>&1 | /usr/bin/grep '^RESULT'
