#!/bin/bash
# Re-runs the JobScanr stack's Apply in OCI Resource Manager until the server is created. Run it in Cloud Shell:
#   bash retry-apply.sh            # the only stack in your tenancy's root compartment
#   bash retry-apply.sh <stack OCID>
# Stops when the Apply succeeds, or on any error other than "Out of host capacity" (so a real problem is shown,
# not retried forever). Keep the Cloud Shell tab open: Cloud Shell ends idle sessions.
set -euo pipefail

WAIT_MINUTES=10
COMPARTMENT="${OCI_TENANCY:?Run this in OCI Cloud Shell (OCI_TENANCY is not set)}"

STACK="${1:-}"
if [ -z "$STACK" ]; then
  STACKS=$(oci resource-manager stack list --compartment-id "$COMPARTMENT" --lifecycle-state ACTIVE --query 'data[].id' --raw-output)
  COUNT=$(echo "$STACKS" | grep -c 'ocid1\.' || true)
  if [ "$COUNT" != 1 ]; then
    echo "Found $COUNT stacks; pass the stack OCID: bash retry-apply.sh <stack OCID>" >&2
    exit 1
  fi
  STACK=$(echo "$STACKS" | grep -o 'ocid1\.[^"]*')
fi
echo "Stack: $STACK"

attempt=0
while true; do
  attempt=$((attempt + 1))
  echo "$(date -u '+%F %T') UTC: attempt $attempt"
  JOB=$(oci resource-manager job create-apply-job --stack-id "$STACK" --execution-plan-strategy AUTO_APPROVED \
    --wait-for-state SUCCEEDED --wait-for-state FAILED --wait-for-state CANCELED --max-wait-seconds 3600 \
    --query 'data.id' --raw-output)
  STATE=$(oci resource-manager job get --job-id "$JOB" --query 'data."lifecycle-state"' --raw-output)

  if [ "$STATE" = SUCCEEDED ]; then
    echo "Server created. Outputs:"
    oci resource-manager job get-job-tf-state --job-id "$JOB" --file - 2>/dev/null |
      python3 -c 'import json,sys; [print(" ", k, "=", v["value"]) for k, v in json.load(sys.stdin).get("outputs", {}).items()]' ||
      echo "  (see the job's Outputs in the console)"
    exit 0
  fi

  LOG=$(oci resource-manager job get-job-logs-content --job-id "$JOB" --raw-output 2>/dev/null || true)
  if echo "$LOG" | grep -qi 'out of host capacity\|out of capacity'; then
    echo "  out of capacity; next try in $WAIT_MINUTES minutes"
    sleep $((WAIT_MINUTES * 60))
    continue
  fi

  echo "Apply ended $STATE with another error, so retrying stops. The end of its log:" >&2
  echo "$LOG" | grep -v '^\s*$' | tail -n 25 >&2
  exit 1
done
