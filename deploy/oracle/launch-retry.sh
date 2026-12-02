#!/bin/bash
# Launches the JobScanr server directly (OCI CLI), retrying while the region is out of capacity. Use it in Cloud
# Shell when Resource Manager's Apply keeps failing. It reuses the network the stack created (subnet
# "jobscanr-public") and the same first-boot script, so the server sets itself up exactly as with the stack.
#
#   Upload cloud-init.sh and this file to Cloud Shell (gear menu -> Upload), then:  bash launch-retry.sh <image OCID>
#
# It asks for the settings, then tries every few minutes. Keep the Cloud Shell tab open. Afterwards, do not run
# the stack's Apply again: it would try to create a second server.
set -euo pipefail

IMAGE="${1:?Pass the image OCID: bash launch-retry.sh ocid1.image.oc1...}"
COMPARTMENT="${OCI_TENANCY:?Run this in OCI Cloud Shell (OCI_TENANCY is not set)}"
OCPUS=1
MEMORY_GB=4
WAIT_SECONDS=300
DIR=$(cd "$(dirname "$0")" && pwd)
[ -f "$DIR/cloud-init.sh" ] || { echo "Upload cloud-init.sh next to this script first." >&2; exit 1; }

SUBNET=$(oci network subnet list --compartment-id "$COMPARTMENT" --display-name jobscanr-public --query 'data[0].id' --raw-output)
AD=$(oci iam availability-domain list --compartment-id "$COMPARTMENT" --query 'data[0].name' --raw-output)
case "$SUBNET" in ocid1.subnet.*) ;; *) echo "No subnet named jobscanr-public: run the stack once first." >&2; exit 1 ;; esac
EXISTING=$(oci compute instance list --compartment-id "$COMPARTMENT" --display-name jobscanr-web --query 'data[?"lifecycle-state"!=`TERMINATED`].id | [0]' --raw-output 2>/dev/null || true)
case "$EXISTING" in ocid1.instance.*) echo "A server named jobscanr-web already exists: $EXISTING" >&2; exit 1 ;; esac

# The same values the stack asks for, checked the same way.
read -rp "SSH public key (the whole ssh-ed25519 ... line): " SSH_KEY
read -rp "DuckDNS name (without .duckdns.org): " DUCKDNS_NAME
read -rsp "DuckDNS token (hidden): " DUCKDNS_TOKEN; echo
read -rp "Supabase URL (https://<ref>.supabase.co): " SUPABASE_URL
read -rp "Supabase publishable/anon key: " SUPABASE_ANON_KEY
read -rsp "GitHub token (only for a private repository; Enter to skip, hidden): " GITHUB_TOKEN; echo
REPO_URL="https://github.com/ghimpumihai/JobScanr.git"
REPO_BRANCH="main"

[[ "$SSH_KEY" =~ ^ssh-(ed25519|rsa)\ [A-Za-z0-9+/=]+ ]] || { echo "That is not an SSH public key line." >&2; exit 1; }
[[ "$DUCKDNS_NAME" =~ ^[a-z0-9-]+$ ]] || { echo "DuckDNS name: lowercase letters, digits, dashes only." >&2; exit 1; }
[[ "$DUCKDNS_TOKEN" =~ ^[0-9a-f-]{36}$ ]] || { echo "The DuckDNS token is a 36-character id." >&2; exit 1; }
[[ "$SUPABASE_URL" =~ ^https://[a-z0-9]+\.supabase\.co$ ]] || { echo "Expected https://<ref>.supabase.co" >&2; exit 1; }
[[ "$SUPABASE_ANON_KEY" =~ ^[A-Za-z0-9._-]+$ ]] || { echo "That does not look like a Supabase key." >&2; exit 1; }
[[ "$GITHUB_TOKEN" =~ ^[A-Za-z0-9_]*$ ]] || { echo "A GitHub token has only letters, digits and underscores." >&2; exit 1; }

# Fill in the first-boot script the way Terraform's templatefile does. Files stay private to this Cloud Shell.
WORK=$(mktemp -d)
chmod 700 "$WORK"
trap 'rm -rf "$WORK"' EXIT
printf '%s\n' "$SSH_KEY" > "$WORK/key.pub"
export DUCKDNS_NAME DUCKDNS_TOKEN SUPABASE_URL SUPABASE_ANON_KEY GITHUB_TOKEN REPO_URL REPO_BRANCH
python3 - "$DIR/cloud-init.sh" "$WORK/user-data.sh" <<'PY'
import os, re, sys
values = {k.lower(): os.environ[k] for k in
          ("DUCKDNS_NAME", "DUCKDNS_TOKEN", "SUPABASE_URL", "SUPABASE_ANON_KEY", "GITHUB_TOKEN", "REPO_URL", "REPO_BRANCH")}
text = open(sys.argv[1]).read()
out = re.sub(r"\$\{(\w+)\}", lambda m: values[m.group(1)], text)
assert "${" not in out
open(sys.argv[2], "w").write(out)
PY

attempt=0
while true; do
  attempt=$((attempt + 1))
  echo "$(date -u '+%F %T') UTC: attempt $attempt"
  if OUT=$(oci compute instance launch --no-retry --compartment-id "$COMPARTMENT" --availability-domain "$AD" \
      --shape VM.Standard.A1.Flex --shape-config "{\"ocpus\":$OCPUS,\"memoryInGBs\":$MEMORY_GB}" \
      --subnet-id "$SUBNET" --image-id "$IMAGE" --assign-public-ip true --boot-volume-size-in-gbs 50 \
      --display-name jobscanr-web --ssh-authorized-keys-file "$WORK/key.pub" --user-data-file "$WORK/user-data.sh" \
      --query 'data.id' --raw-output 2>&1); then
    INSTANCE="$OUT"
    break
  fi
  if echo "$OUT" | grep -q 'Out of host capacity'; then
    echo "  out of capacity; next try in $((WAIT_SECONDS / 60)) minutes"
    sleep "$WAIT_SECONDS"
  elif echo "$OUT" | grep -q 'TooManyRequests'; then
    echo "  Oracle asked to slow down; next try in 15 minutes"
    sleep 900
  else
    echo "Launch failed with another error, so retrying stops:" >&2
    echo "$OUT" >&2
    exit 1
  fi
done

echo "Server created: $INSTANCE. Waiting for it to start..."
oci compute instance get --instance-id "$INSTANCE" --wait-for-state RUNNING --max-wait-seconds 900 >/dev/null
IP=$(oci compute instance list-vnics --instance-id "$INSTANCE" --query 'data[0]."public-ip"' --raw-output)
echo
echo "Public IP: $IP"
echo "It now sets itself up for 5-10 minutes. Follow it from your computer:"
echo "  ssh ubuntu@$IP 'sudo tail -f /var/log/cloud-init-output.log'"
echo "Then open https://$DUCKDNS_NAME.duckdns.org"
