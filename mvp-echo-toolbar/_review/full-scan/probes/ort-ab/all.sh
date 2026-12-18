#!/bin/bash
# full stage-1 sweep (sequential; Redux GPU is slow on the software adapter, RTF ~68)
cd "$(dirname "$0")"
for a in A B C; do ./run.sh $a whistle wasm ref,a,b,silence; ./run.sh $a whistle gpu ref,a,b,silence; done
for a in A B C; do ./run.sh $a redux wasm ref,a,b,silence; done
for a in A B C; do ./run.sh $a redux gpu ref,silence; done
