#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

DEFAULT_PORT="${PORT:-8080}"
BASE_URL="${BIZOBS_BASE_URL:-http://127.0.0.1:${DEFAULT_PORT}}"
SERVER_PORT="${PORT:-}"
if [[ -z "$SERVER_PORT" ]]; then
  SERVER_PORT="$(node -e 'const u = new URL(process.argv[1]); console.log(u.port || (u.protocol === "https:" ? "443" : "80"));' "$BASE_URL")"
fi
SERVER_LOG="${ROOT_DIR}/logs/chaos-regression-gate-server.log"
mkdir -p "${ROOT_DIR}/logs"

SERVER_PID=""
cleanup() {
  if [[ -n "$SERVER_PID" ]] && kill -0 "$SERVER_PID" >/dev/null 2>&1; then
    kill "$SERVER_PID" >/dev/null 2>&1 || true
    wait "$SERVER_PID" >/dev/null 2>&1 || true
  fi
}
trap cleanup EXIT

if curl -fsS "${BASE_URL}/api/health" >/dev/null 2>&1; then
  echo "Using already-running server at ${BASE_URL}"
  BIZOBS_BASE_URL="$BASE_URL" npm run test:chaos-regression
  exit 0
fi

if [[ ! -f "${ROOT_DIR}/dist/routes/gremlin.js" ]]; then
  echo "Missing dist runtime artifacts; running build:agents"
  npm run build:agents
fi

echo "Starting local server for chaos regression gate"
PORT="$SERVER_PORT" node --require ./otel.cjs server.js >"$SERVER_LOG" 2>&1 &
SERVER_PID=$!

echo -n "Waiting for server readiness"
for _ in {1..60}; do
  if curl -fsS "${BASE_URL}/api/health" >/dev/null 2>&1; then
    echo ""
    echo "Server is ready at ${BASE_URL}"
    BIZOBS_BASE_URL="$BASE_URL" npm run test:chaos-regression
    exit 0
  fi
  echo -n "."
  sleep 2
done

echo ""
echo "Server did not become ready in time. Last server log lines:"
tail -n 120 "$SERVER_LOG" || true
exit 1
