#!/usr/bin/env bash
# Sends every pam-access-discovery route through the shadowdiff proxy. Without PAM_TOKEN this covers routing
# and the unauthenticated rejection; with a token it also covers validation and missing-resource answers.
set -euo pipefail

proxy=${SHADOW_URL:-http://127.0.0.1:8080}
missing=00000000-0000-4000-8000-000000000000
auth=()
if [[ -n ${PAM_TOKEN:-} ]]; then
  auth=(-H "Authorization: Bearer $PAM_TOKEN")
fi

send() {
  local method=$1 path=$2 body=${3:-} status
  local args=()
  if [[ -n $body ]]; then
    args=(-H 'Content-Type: application/json' --data "$body")
  fi
  status=$(curl -sS --max-time 30 -o /dev/null -w '%{http_code}' "${auth[@]}" "${args[@]}" -X "$method" "$proxy$path")
  printf '%s %s %s\n' "$status" "$method" "$path"
}

ar=/api/v1/pam/access-requests
send POST "$ar" '{}'
send POST "$ar" '{"duration":"1h","accountId":"'"$missing"'"}'
send GET "$ar?folderId=$missing"
send GET "$ar"
send GET "$ar/pending-my-approval"
send GET "$ar/pending-my-approval/count"
send GET "$ar/accounts/$missing/approvers"

folders=/api/v1/pam/folders/$missing/approval-configuration
send GET "$folders"
send PUT "$folders" '{"steps":[]}'
send PUT "$folders" '{"steps":[{"approvers":[]},{"approvers":[]}]}'
send GET "$folders/slack-matches?workflowIntegrationId=$missing"

ds=/api/v1/pam/discovery-sources
send GET "$ds/types"
send GET "$ds"
send GET "$ds/$missing/runs"
send GET "$ds/$missing/discovered-accounts"
send GET "$ds/$missing/stale-accounts"
send POST "$ds/$missing/discovered-accounts/import" '{}'
for type in active-directory unix postgres mssql; do
  send POST "$ds/$type" '{}'
  send GET "$ds/$type/$missing"
  send PATCH "$ds/$type/$missing" '{}'
  send DELETE "$ds/$type/$missing"
  send POST "$ds/$type/$missing/scan"
done
