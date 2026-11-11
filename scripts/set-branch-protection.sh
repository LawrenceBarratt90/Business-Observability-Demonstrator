#!/usr/bin/env bash
set -euo pipefail

# Applies/updates branch protection so the chaos regression check is required.
# Usage:
#   GH_ADMIN_TOKEN=<github_pat_with_repo_admin_scope> bash scripts/set-branch-protection.sh
# Optional:
#   REPO_OWNER=LawrenceBarratt90 REPO_NAME=Business-Observability-Demonstrator TARGET_BRANCH=main REQUIRED_CHECK=semantic-chaos-regression GH_ADMIN_TOKEN=... bash scripts/set-branch-protection.sh

REPO_OWNER="${REPO_OWNER:-LawrenceBarratt90}"
REPO_NAME="${REPO_NAME:-Business-Observability-Demonstrator}"
TARGET_BRANCH="${TARGET_BRANCH:-main}"
REQUIRED_CHECK="${REQUIRED_CHECK:-semantic-chaos-regression}"
GH_API="https://api.github.com"

if [[ -z "${GH_ADMIN_TOKEN:-}" ]]; then
  echo "GH_ADMIN_TOKEN is required (repo admin scope)."
  exit 1
fi

if ! command -v jq >/dev/null 2>&1; then
  echo "jq is required. Install jq and retry."
  exit 1
fi

AUTH_HEADER="Authorization: Bearer ${GH_ADMIN_TOKEN}"
API_HEADER="Accept: application/vnd.github+json"

PROTECTION_URL="${GH_API}/repos/${REPO_OWNER}/${REPO_NAME}/branches/${TARGET_BRANCH}/protection"

# 1) Read existing protection (if any)
HTTP_CODE=$(curl -sS -o /tmp/branch_protection.json -w "%{http_code}" \
  -H "$AUTH_HEADER" \
  -H "$API_HEADER" \
  -H "X-GitHub-Api-Version: 2022-11-28" \
  "$PROTECTION_URL")

if [[ "$HTTP_CODE" != "200" ]]; then
  # 2) No protection exists yet: create baseline protection with required status checks.
  cat >/tmp/branch_protection_payload.json <<EOF
{
  "required_status_checks": {
    "strict": true,
    "contexts": ["${REQUIRED_CHECK}"]
  },
  "enforce_admins": false,
  "required_pull_request_reviews": null,
  "restrictions": null,
  "required_linear_history": false,
  "allow_force_pushes": false,
  "allow_deletions": false,
  "block_creations": false,
  "required_conversation_resolution": false,
  "lock_branch": false,
  "allow_fork_syncing": false
}
EOF

  CREATE_CODE=$(curl -sS -o /tmp/branch_protection_apply.json -w "%{http_code}" -X PUT \
    -H "$AUTH_HEADER" \
    -H "$API_HEADER" \
    -H "X-GitHub-Api-Version: 2022-11-28" \
    "$PROTECTION_URL" \
    --data-binary @/tmp/branch_protection_payload.json)

  if [[ "$CREATE_CODE" != "200" ]]; then
    echo "Failed to create branch protection (HTTP ${CREATE_CODE})."
    cat /tmp/branch_protection_apply.json
    exit 1
  fi
else
  # 3) Protection exists: preserve current settings and append required check if missing.
  CURRENT_CONTEXTS=$(jq -r '.required_status_checks.contexts // [] | .[]' /tmp/branch_protection.json || true)
  if echo "$CURRENT_CONTEXTS" | grep -Fxq "$REQUIRED_CHECK"; then
    echo "Required check already present: ${REQUIRED_CHECK}"
  fi

  jq --arg check "$REQUIRED_CHECK" '
    .required_status_checks.strict = true |
    .required_status_checks.contexts = (((.required_status_checks.contexts // []) + [$check]) | unique)
  ' /tmp/branch_protection.json >/tmp/branch_protection_payload.json

  UPDATE_CODE=$(curl -sS -o /tmp/branch_protection_apply.json -w "%{http_code}" -X PUT \
    -H "$AUTH_HEADER" \
    -H "$API_HEADER" \
    -H "X-GitHub-Api-Version: 2022-11-28" \
    "$PROTECTION_URL" \
    --data-binary @/tmp/branch_protection_payload.json)

  if [[ "$UPDATE_CODE" != "200" ]]; then
    echo "Failed to update branch protection (HTTP ${UPDATE_CODE})."
    cat /tmp/branch_protection_apply.json
    exit 1
  fi
fi

# 4) Verify final settings
VERIFY_CODE=$(curl -sS -o /tmp/branch_protection_verify.json -w "%{http_code}" \
  -H "$AUTH_HEADER" \
  -H "$API_HEADER" \
  -H "X-GitHub-Api-Version: 2022-11-28" \
  "$PROTECTION_URL")

if [[ "$VERIFY_CODE" != "200" ]]; then
  echo "Protection apply may have succeeded, but verification failed (HTTP ${VERIFY_CODE})."
  exit 1
fi

if jq -e --arg check "$REQUIRED_CHECK" '.required_status_checks.contexts // [] | index($check) != null' /tmp/branch_protection_verify.json >/dev/null; then
  echo "Branch protection set on ${REPO_OWNER}/${REPO_NAME}:${TARGET_BRANCH}"
  echo "Required check: ${REQUIRED_CHECK}"
else
  echo "Verification failed: required check not present after update."
  cat /tmp/branch_protection_verify.json
  exit 1
fi
