#!/usr/bin/env bash
set -euo pipefail

URL="${BIZOBS_WATCHDOG_URL:-http://127.0.0.1:8080/api/health}"
TIMEOUT_SECS="${BIZOBS_WATCHDOG_TIMEOUT_SECS:-30}"
MAX_FAILURES="${BIZOBS_WATCHDOG_MAX_FAILURES:-3}"
STATE_FILE="${BIZOBS_WATCHDOG_STATE_FILE:-/tmp/bizobs-watchdog.failcount}"
SERVICE_NAME="${BIZOBS_WATCHDOG_SERVICE:-bizobs-server.service}"
# Auto-restart safety net: cap restarts so a persistent failure still surfaces
# to an operator instead of restart-looping forever.
RESTART_COUNT_FILE="${BIZOBS_WATCHDOG_RESTART_COUNT_FILE:-/tmp/bizobs-watchdog.restartcount}"
MAX_AUTO_RESTARTS="${BIZOBS_WATCHDOG_MAX_AUTO_RESTARTS:-5}"

read_restart_count() {
  if [[ -f "$RESTART_COUNT_FILE" ]]; then
    cat "$RESTART_COUNT_FILE" 2>/dev/null || echo "0"
  else
    echo "0"
  fi
}

write_restart_count() {
  printf '%s\n' "$1" > "$RESTART_COUNT_FILE"
}

read_failures() {
  if [[ -f "$STATE_FILE" ]]; then
    cat "$STATE_FILE" 2>/dev/null || echo "0"
  else
    echo "0"
  fi
}

write_failures() {
  local value="$1"
  printf '%s\n' "$value" > "$STATE_FILE"
}

if curl -fsS --max-time "$TIMEOUT_SECS" "$URL" >/dev/null; then
  write_failures 0
  write_restart_count 0
  exit 0
fi

failures="$(read_failures)"
if ! [[ "$failures" =~ ^[0-9]+$ ]]; then
  failures=0
fi

failures=$((failures + 1))
write_failures "$failures"

if (( failures < MAX_FAILURES )); then
  echo "[watchdog] Health probe failed ($failures/$MAX_FAILURES). Backend left running." >&2
  exit 0
fi

restarts="$(read_restart_count)"
if ! [[ "$restarts" =~ ^[0-9]+$ ]]; then
  restarts=0
fi

if (( restarts >= MAX_AUTO_RESTARTS )); then
  echo "[watchdog] Health probe failed $failures times and auto-restart limit ($MAX_AUTO_RESTARTS) reached. Automatic restart disabled; operator action required." >&2
  exit 1
fi

restarts=$((restarts + 1))
write_restart_count "$restarts"
echo "[watchdog] Health probe failed $failures times. Auto-restarting $SERVICE_NAME (attempt $restarts/$MAX_AUTO_RESTARTS)..." >&2
systemctl restart "$SERVICE_NAME" 2>&1 || true
write_failures 0
exit 0
