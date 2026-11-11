#!/usr/bin/env bash
# Safety-net sweep: kills orphaned duplicate journey-step child processes that
# the service-manager lost track of (race condition under concurrent LoadRunner
# traffic can spawn 2 processes for the same step before the first is registered).
# Only ever touches children of the bizobs-server main PID; never the server itself.
set -uo pipefail

API_URL="${BIZOBS_API_URL:-http://127.0.0.1:8080}"
MAIN_PID="$(systemctl show bizobs-server.service -p MainPID --value 2>/dev/null)"

[[ -n "$MAIN_PID" && "$MAIN_PID" != "0" ]] || exit 0

tracked_pids="$(curl -fsS --max-time 5 "$API_URL/api/admin/services/status" 2>/dev/null \
  | python3 -c 'import json,sys
try:
    d=json.load(sys.stdin)
    for s in d.get("services", []):
        print(s.get("pid"))
except Exception:
    pass' 2>/dev/null)"

[[ -n "$tracked_pids" ]] || exit 0

actual_pids="$(pgrep -P "$MAIN_PID" 2>/dev/null)"
[[ -n "$actual_pids" ]] || exit 0

orphans="$(comm -23 <(echo "$actual_pids" | sort -n) <(echo "$tracked_pids" | sort -n))"

for pid in $orphans; do
  [[ -d "/proc/$pid" ]] || continue
  echo "[dedupe] Killing orphaned duplicate service process PID $pid"
  kill -TERM "$pid" 2>/dev/null || true
done
