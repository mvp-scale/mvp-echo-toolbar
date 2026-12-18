#!/bin/bash
# usage: run.sh <arm A|B|C> <row redux|whistle|v2dec> <gpu|wasm> [clips]   -> one RESULT line, saved under $WORK/out
HERE=$(cd "$(dirname "$0")" && pwd); REPO=$(cd "$HERE/../../../.." && pwd)
export WORK=${WORK:-$HOME/.cache/mvp-echo-probes/ort-ab}
case $1 in
  A) V=1.30.0; B=ort.webgpu.bundle.min.mjs;;
  B) V=1.31.1; B=ort.webgpu.bundle.min.mjs;;
  C) V=1.24.1; B=ort.bundle.min.mjs;;
esac
export ORT_DIR=$WORK/ort/$V/package/dist ORT_BUNDLE=$B ARM_LABEL=$V ROW=$2 MODE=$3 CLIPS=${4:-ref,silence}
mkdir -p $WORK/out
cd $HERE && timeout 3400 $REPO/node_modules/electron/dist/electron --no-sandbox --disable-gpu-sandbox --ozone-platform=headless --enable-unsafe-webgpu --use-webgpu-adapter=swiftshader --use-angle=swiftshader $HERE/main.js 2>&1 | /usr/bin/grep '^RESULT' | tee $WORK/out/$1-$2-$3.json
