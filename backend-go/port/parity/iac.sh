#!/usr/bin/env bash
# Rejection parity for the IaC routes; with IAC_TOKEN, IAC_PROJECT_ID and IAC_STACK_ID also the read routes.
set -euo pipefail
base=${SHADOW_URL:-http://127.0.0.1:8080}/api/v1/iac
missing=00000000-0000-4000-8000-000000000001
zeros=sha256=0000000000000000000000000000000000000000000000000000000000000000

request() {
  local want=$1 method=$2 path=$3 result
  shift 3
  result=$(curl -sS --max-time 40 -X "$method" -w $'\n%{http_code}' "$@" "$base$path")
  if [[ ${result##*$'\n'} != "$want" ]]; then
    printf '%s %s: expected %s, got %s: %s\n' "$method" "$path" "$want" "${result##*$'\n'}" "${result%$'\n'*}" >&2
    return 1
  fi
  printf '%s\n' "${result%$'\n'*}"
}

request 401 GET "/projects/$missing/stacks" >/dev/null
request 401 POST "/projects/$missing/stacks/$missing/runs" -H 'Content-Type: application/json' --data '{}' >/dev/null
request 401 POST "/projects/$missing/stacks/$missing/runs/$missing/retry" >/dev/null
request 401 POST /executor/jobs/claim >/dev/null
for route in "POST /job/heartbeat" "GET /job/source" "GET /job/variables" "GET /job/plan" \
  "GET /job/state" "POST /job/state/unlock"; do
  request 401 ${route%% *} "/executor${route#* }" >/dev/null
done
request 401 GET /executor/job/source -H 'x-infisical-iac-job-token: not-a-token' >/dev/null
# The body is validated before the handler reads the job token, as in Fastify.
request 422 POST /executor/job/result >/dev/null
request 401 POST /executor/job/logs -H 'x-infisical-iac-job-token: not-a-token' -H 'Content-Type: application/octet-stream' --data-binary 'line' >/dev/null
request 401 POST /executor/job/state -H 'x-infisical-iac-job-token: not-a-token' -H 'Content-Type: application/octet-stream' --data-binary '{}' >/dev/null
request 401 POST /webhooks/github -H 'x-hub-signature-256: sha256=short' -H 'x-github-event: push' --data '{}' >/dev/null
request 200 POST /webhooks/github -H "x-hub-signature-256: $zeros" -H 'x-github-event: ping' -H 'Content-Type: application/json' --data '{}' >/dev/null
request 401 POST /webhooks/github -H "x-hub-signature-256: $zeros" -H 'x-github-event: push' -H 'Content-Type: application/json' --data '{}' >/dev/null
[[ -n ${IAC_TOKEN:-} ]] || exit 0

: "${IAC_PROJECT_ID:?set an infra-management project ID}"
: "${IAC_STACK_ID:?set a stack ID in that project}"
auth=(-H "Authorization: Bearer $IAC_TOKEN")
request 200 GET "/projects/$IAC_PROJECT_ID/stacks" "${auth[@]}" >/dev/null
request 200 GET "/projects/$IAC_PROJECT_ID/stacks/$IAC_STACK_ID/runs" "${auth[@]}" >/dev/null
request 404 POST "/projects/$IAC_PROJECT_ID/stacks/$IAC_STACK_ID/runs/$missing/retry" "${auth[@]}" >/dev/null
request 422 GET "/projects/$IAC_PROJECT_ID/stacks/$IAC_STACK_ID/runs/$missing/logs?cursor=1a" "${auth[@]}" >/dev/null
request 422 POST "/projects/$IAC_PROJECT_ID/stacks/$IAC_STACK_ID/runs" "${auth[@]}" -H 'Content-Type: application/json' --data '{"kind":"nope"}' >/dev/null
