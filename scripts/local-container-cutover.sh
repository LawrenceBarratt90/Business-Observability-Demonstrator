#!/usr/bin/env bash
set -euo pipefail

ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
node "$ROOT/scripts/local-container-migration.js" ensure-secrets
export BIZOBS_CANARY_SECRET_GID=${BIZOBS_CANARY_SECRET_GID:-$(stat -c %g "$ROOT/.canary-secrets/manual-worker-token")}
export BIZOBS_CANARY_MODEL_DIR=${BIZOBS_CANARY_MODEL_DIR:-$HOME/.ollama/models}
COMPOSE=(docker compose -f "$ROOT/docker-compose.canary.yml" -f "$ROOT/docker-compose.local.yml")

rollback() {
  printf '%s\n' 'Stopping pooled owners before restoring the original host service.'
  docker exec bizobs-container-canary-postgres-1 psql -U bizobs -d bizobs_production -c \
    'UPDATE journeys SET desired=false,generation=generation+1 WHERE desired' >/dev/null 2>&1 || true
  "${COMPOSE[@]}" stop controller scheduler manual-worker agentic-worker || true
  docker exec bizobs-container-canary-postgres-1 psql -U bizobs -d bizobs_production -c \
    "UPDATE runs SET state='cancelled',finished_at=clock_timestamp(),owner=NULL WHERE state IN ('pending','queued','active','uncertain')" >/dev/null 2>&1 || true
  local state
  state=$(node "$ROOT/scripts/local-container-migration.js" unit-state)
  if [[ "$state" == "enabled" ]]; then
    sudo systemctl enable --now bizobs-server.service
  else
    sudo systemctl start bizobs-server.service
  fi
  printf '%s\n' 'Original host service restored; private migration backups retained.'
}

if [[ "${1:-activate}" == "rollback" ]]; then
  rollback
  exit 0
fi
if [[ "${1:-activate}" != "activate" ]]; then
  printf '%s\n' 'Usage: bash scripts/local-container-cutover.sh [activate|rollback]' >&2
  exit 1
fi

node "$ROOT/scripts/local-container-migration.js" prepare
node "$ROOT/scripts/local-container-migration.js" verify-source
node "$ROOT/scripts/local-load-preflight.js"
"${COMPOSE[@]}" config --quiet
node "$ROOT/scripts/local-container-migration.js" seed
printf '%s\n' 'The next command requires local operator privileges and stops the old host owner.'
sudo systemctl disable --now bizobs-server.service
trap 'printf "%s\n" "Activation failed; restoring the original host backend." >&2; rollback' ERR
"${COMPOSE[@]}" up -d --no-build --wait --wait-timeout 240
node "$ROOT/scripts/local-container-migration.js" activate
node "$ROOT/scripts/local-container-migration.js" verify
trap - ERR
printf '%s\n' 'Local pooled container activation verified. Original files and rollback backups remain intact.'