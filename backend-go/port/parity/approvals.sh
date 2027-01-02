#!/usr/bin/env bash
set -euo pipefail

proxy=${SHADOW_URL:-http://127.0.0.1:8080}
project=${APPROVAL_PROJECT_ID:-00000000-0000-4000-8000-000000000001}
missing=00000000-0000-4000-8000-000000000000
auth=()
if [[ -n ${APPROVAL_TOKEN:-} ]]; then
  auth=(-H "Authorization: Bearer $APPROVAL_TOKEN")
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

base=/api/v1/approval-policies
for type in pam-access cert-request cert-revocation cert-deletion cert-code-signing secret-change; do
  path="$base/$type"
  scope=project
  case "$type" in
    pam-access) scope=pam-folder ;;
    cert-revocation|cert-deletion) scope=pki-application ;;
  esac
  query="?scope=$scope&scopeId=$project"
  case "$type" in
    pam-access|cert-code-signing|secret-change)
      send GET "$path/auto-approval/catalog$query"
      send GET "$path/auto-approval/options$query"
      ;;
  esac
  [[ $type != secret-change ]] || continue
  send POST "$path" '{}'
  send GET "$path$query"
  send GET "$path/$missing"
  send PATCH "$path/$missing" '{"name":"missing"}'
  send DELETE "$path/$missing"
  send POST "$path/check-policy-match" '{"projectId":"'"$project"'","inputs":{}}'
  send GET "$path/requests$query"
  send POST "$path/requests" '{}'
  send GET "$path/requests/$missing"
  send POST "$path/requests/$missing/approve" '{}'
  send POST "$path/requests/$missing/reject" '{}'
  send POST "$path/requests/$missing/break-glass" '{"bypassReason":"Fixture emergency"}'
  send POST "$path/requests/$missing/cancel"
  send GET "$path/grants$query"
  send GET "$path/grants/$missing"
  send POST "$path/grants/$missing/revoke" '{}'
done

send GET /api/v1/delegated-approvals/options
send POST /api/v1/delegated-approvals/callback '{}'
