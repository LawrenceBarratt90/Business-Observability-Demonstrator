#!/usr/bin/env bash
# Demo-only: drives a steady stream of full 6-step agentic AI journeys (Boots)
# against the already-running bizobs-server so the agentic services show real,
# continuous throughput in Dynatrace. Safe to Ctrl+C / kill at any time.
set -uo pipefail

API_URL="${BIZOBS_API_URL:-http://localhost:8080}"
INTERVAL_SECONDS="${INTERVAL_SECONDS:-15}"
DURATION_MINUTES="${DURATION_MINUTES:-30}"
END_TIME=$(( $(date +%s) + DURATION_MINUTES * 60 ))

CUSTOMERS=("alice_thompson" "bob_martinez" "carol_chen" "david_kumar" "emma_wilson" "frank_rodriguez")

echo "[demo-agentic-load] Starting: 1 journey every ${INTERVAL_SECONDS}s for ${DURATION_MINUTES} minutes against ${API_URL}"

run_count=0
while [ "$(date +%s)" -lt "$END_TIME" ]; do
  customer="${CUSTOMERS[$((run_count % ${#CUSTOMERS[@]}))]}"
  journey_id="demoload_$(date +%s)_${run_count}"

  response=$(curl -s --max-time 300 -X POST "${API_URL}/api/journey-simulation/simulate-journey" \
    -H 'Content-Type: application/json' \
    -d '{
      "journeyId": "'"${journey_id}"'",
      "customerId": "'"${customer}"'",
      "chained": true,
      "thinkTimeMs": 250,
      "journey": {
        "name": "AI Agent Identity Test",
        "journeyType": "AI Agent Identity Test",
        "executionEngine": "agentic",
        "companyName": "Boots",
        "domain": "https://www.boots.com",
        "industryType": "Health and Beauty Retail",
        "steps": [
          {"stepName": "JourneyIntentAgent", "serviceName": "journeyintentagentservice-boots-aiagentidentitytest-agentic", "description": "Classify customer intent"},
          {"stepName": "CustomerContextAgent", "serviceName": "customercontextagentservice-boots-aiagentidentitytest-agentic", "description": "Gather customer context"},
          {"stepName": "GiftReasoningAgent", "serviceName": "giftreasoningagentservice-boots-aiagentidentitytest-agentic", "description": "Reason about gift options"},
          {"stepName": "AvailabilityAgent", "serviceName": "availabilityagentservice-boots-aiagentidentitytest-agentic", "description": "Check stock availability"},
          {"stepName": "CartAssemblyAgent", "serviceName": "cartassemblyagentservice-boots-aiagentidentitytest-agentic", "description": "Assemble cart"},
          {"stepName": "CheckoutAgent", "serviceName": "checkoutagentservice-boots-aiagentidentitytest-agentic", "description": "Complete checkout"}
        ]
      }
    }' || echo '{"error":"curl_failed_or_timed_out"}')

  ok=$(echo "$response" | grep -o '"success":true' || true)
  run_count=$((run_count + 1))
  if [ -n "$ok" ]; then
    echo "[demo-agentic-load] #${run_count} journey ${journey_id} (${customer}) OK"
  else
    echo "[demo-agentic-load] #${run_count} journey ${journey_id} (${customer}) FAILED: ${response:0:200}"
  fi

  sleep "$INTERVAL_SECONDS"
done

echo "[demo-agentic-load] Finished after ${run_count} journeys."
