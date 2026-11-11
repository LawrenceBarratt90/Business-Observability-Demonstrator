#!/usr/bin/env bash
set -euo pipefail

ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
TOKEN="$ROOT/.canary-secrets/manual-worker-token"
if [[ ! -f "$TOKEN" ]]; then
  printf '%s\n' 'Prepare the private canary worker token before starting the stack.' >&2
  exit 1
fi
export BIZOBS_CANARY_SECRET_GID=${BIZOBS_CANARY_SECRET_GID:-$(stat -c %g "$TOKEN")}
export BIZOBS_CANARY_MODEL_DIR=${BIZOBS_CANARY_MODEL_DIR:-$HOME/.ollama/models}
if [[ ! -d "$BIZOBS_CANARY_MODEL_DIR" ]]; then
  printf '%s\n' 'Set BIZOBS_CANARY_MODEL_DIR to an existing model directory.' >&2
  exit 1
fi
exec docker compose -f "$ROOT/docker-compose.canary.yml" "$@"