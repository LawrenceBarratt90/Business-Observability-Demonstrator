#!/usr/bin/env bash
set -euo pipefail

ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
cd "$ROOT"
TOKEN_FILE="$ROOT/.canary-secrets/dynatrace-smartscape-token"
if [[ "${1:-}" == "--if-missing" && -s "$TOKEN_FILE" ]]; then
  node --input-type=module -e 'import fs from "node:fs"; import {saveSmartscapeToken} from "./lib/primary-tag-upserts.js"; saveSmartscapeToken(".canary-secrets",fs.readFileSync(process.argv[1],"utf8"));' "$TOKEN_FILE"
  exit 0
fi
if [[ -n "${BIZOBS_SMARTSCAPE_TOKEN_FILE:-}" ]]; then
  node --input-type=module -e 'import fs from "node:fs"; import {saveSmartscapeToken} from "./lib/primary-tag-upserts.js"; saveSmartscapeToken(".canary-secrets",fs.readFileSync(process.env.BIZOBS_SMARTSCAPE_TOKEN_FILE,"utf8")); console.log("Smartscape credential stored privately; trace-ingest credential unchanged.");'
  exit 0
fi
if [[ ! -t 0 ]]; then
  printf '%s\n' 'Smartscape token is required. Run ./bizobs tags --configure in a local terminal, or set BIZOBS_SMARTSCAPE_TOKEN_FILE to a private credential file.' >&2
  exit 1
fi
printf '%s\n' 'Smartscape service tagging credential (stored separately from trace ingestion):'
printf '%s\n' '  Automatic tagging requires a platform token (dt0s16) with:'
printf '%s\n' '    openpipeline:events.smartscape:ingest, storage:spans:read, storage:buckets:read'
printf '%s\n' '  Native API tokens are supported only for manual sync, not automatic discovery.'
IFS= read -rs -p 'Enter token (hidden): ' TOKEN
printf '\n'
printf '%s' "$TOKEN" | node --input-type=module -e 'import {saveSmartscapeToken} from "./lib/primary-tag-upserts.js"; let token=""; for await(const chunk of process.stdin) token+=chunk; saveSmartscapeToken(".canary-secrets",token); console.log("Smartscape credential stored privately; trace-ingest credential unchanged.");'
unset TOKEN