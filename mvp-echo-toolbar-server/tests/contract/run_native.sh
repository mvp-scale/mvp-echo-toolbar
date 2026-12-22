#!/usr/bin/env bash
# Start the server natively on CPU, wait until the model is loaded, run the contract tests, stop the server.
#   tests/contract/run_native.sh [MODEL]            (default local-fast)
# Optional env: KEYS=1 (turn keys on with a temporary key file), LONG=1 (also run the 10-minute clip),
#               PORT (default 8765), MODEL_DIR (default <server>/.cache/models), WAIT_S (default 900)
set -u
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SERVER="$(cd "$HERE/../.." && pwd)"
MODEL="${1:-local-fast}"
PORT="${PORT:-8765}"
URL="http://127.0.0.1:$PORT"
WAIT_S="${WAIT_S:-900}"
TMP="$(mktemp -d)"
PY="$SERVER/.venv/bin/python"
SRV_PID=""
cleanup() { [ -n "$SRV_PID" ] && kill "$SRV_PID" 2>/dev/null && wait "$SRV_PID" 2>/dev/null; rm -rf "$TMP"; }
trap cleanup EXIT

API_KEY=""; ENFORCED=0; KEYS_FILE="$TMP/none/api-keys.json"
if [ "${KEYS:-0}" = "1" ]; then
  API_KEY="test-key-$$"; ENFORCED=1; KEYS_FILE="$TMP/api-keys.json"
  printf '{"keys":[{"key":"%s","name":"contract","active":true}]}' "$API_KEY" > "$KEYS_FILE"
fi

[ -f "$SERVER/.cache/fixtures/long-600s.wav" ] || "$PY" "$HERE/make_fixtures.py" || exit 2

cd "$SERVER" || exit 2
MODEL="$MODEL" PROVIDER=cpu PORT="$PORT" HOST=127.0.0.1 MODEL_DIR="${MODEL_DIR:-$SERVER/.cache/models}" \
  KEYS_FILE="$KEYS_FILE" "$PY" -m echo_server > "$TMP/server.log" 2>&1 &
SRV_PID=$!

echo "waiting for $MODEL to load (up to $WAIT_S s)..."
for ((i = 0; i < WAIT_S; i++)); do
  kill -0 "$SRV_PID" 2>/dev/null || { echo "server exited early:"; tail -20 "$TMP/server.log"; exit 3; }
  if curl -sf "$URL/health" | grep -q '"state": *"loaded"'; then break; fi
  sleep 1
done
curl -sf "$URL/health" | grep -q '"state": *"loaded"' || { echo "model not loaded in time:"; tail -20 "$TMP/server.log"; exit 3; }
echo "loaded after about $i s"

rc=0
ECHO_SERVER_URL="$URL" ECHO_API_KEY="$API_KEY" ECHO_KEYS_ENFORCED="$ENFORCED" ECHO_MODEL="$MODEL" \
  node --test "$HERE/contract.test.mjs" || rc=1
if [ "${LONG:-0}" = "1" ]; then
  "$PY" "$HERE/long_clip.py" --url "$URL" --key "$API_KEY" --model "$MODEL" || rc=1
fi
[ "$rc" = 0 ] || { echo "--- server log tail ---"; tail -15 "$TMP/server.log"; }
exit $rc
