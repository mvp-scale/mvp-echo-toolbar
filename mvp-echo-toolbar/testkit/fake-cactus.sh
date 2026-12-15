#!/bin/sh
# Stand-in for the bundled Windows Cactus runner on Linux (local app check). Same contract
# as cactus-bin/cactus.exe: --model <file.cact> --audio <wav> [--audio-language l] [--threads n];
# one JSON line {"text",...} on stdout; a missing/empty model or audio exits 1 with one stderr line.
model=""; audio=""
while [ $# -gt 0 ]; do
  case "$1" in
    --model) model="$2"; shift 2 ;;
    --audio) audio="$2"; shift 2 ;;
    *) shift ;;
  esac
done
if [ ! -s "$model" ]; then echo "cannot load $model: unreadable" >&2; exit 1; fi
if [ ! -s "$audio" ]; then echo "cannot read $audio (RIFF WAV)" >&2; exit 1; fi
echo '{"text":"fake cactus transcript","language":"en","ttft_ms":1,"decode_tps":1}'
