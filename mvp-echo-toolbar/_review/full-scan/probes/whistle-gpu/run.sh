#!/bin/bash
# usage: run.sh <gpu|wasm> <fp32|fp16> [clips]  -> one RESULT line (ORT-Web 1.30.0 /webgpu bundle, SwiftShader)
HERE=$(cd "$(dirname "$0")" && pwd); REPO=$(cd "$HERE/../../../.." && pwd)
export WORK=${WORK:-$HOME/.cache/mvp-echo-probes/ort-ab}
export ORT_DIR=$WORK/ort/1.30.0/package/dist ORT_BUNDLE=ort.webgpu.bundle.min.mjs MODE=$1 VARIANT=$2 CLIPS=${3:-ref,a,b,silence}
export LOADER=$WORK/whistle-loader.mjs
(cd $REPO && npx esbuild app/renderer/app/webgpu/loaders/whistle-js.ts --bundle --format=esm --external:onnxruntime-web --outfile=$LOADER --log-level=error)
cd $HERE && timeout 1400 $REPO/node_modules/electron/dist/electron --no-sandbox --disable-gpu-sandbox --ozone-platform=headless --enable-unsafe-webgpu --use-webgpu-adapter=swiftshader --use-angle=swiftshader $HERE/main.js 2>&1 | /usr/bin/grep '^RESULT' | tee $WORK/out/whistle-loader-$1-$2.json
