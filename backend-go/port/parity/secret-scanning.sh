#!/usr/bin/env bash
# Sends the secret-scanning unit's ported routes through the shadowdiff proxy. Without tokens it sends only the
# rejections every client can trigger; set SS_TOKEN (a user JWT), SS_ORG_ID and SS_PROJECT_ID to also send the
# authenticated reads.
set -euo pipefail
base=${SHADOW_URL:-http://127.0.0.1:8080}
missing=00000000-0000-4000-8000-000000000002

request() {
  local status=$1 method=$2 path=$3 token=$4 body=${5-} response
  local -a args=(-sS --max-time 30 -X "$method" -w $'\n%{http_code}')
  [[ -z "$token" ]] || args+=(-H "Authorization: Bearer $token")
  [[ -z "$body" ]] || args+=(-H 'Content-Type: application/json' --data "$body")
  response=$(curl "${args[@]}" "$base$path")
  if [[ ${response##*$'\n'} != "$status" ]]; then
    printf '%s %s: expected %s, got %s\n' "$method" "$path" "$status" "${response##*$'\n'}" >&2
    return 1
  fi
}

for type in github gitlab bitbucket; do
  ds=/api/v2/secret-scanning/data-sources/$type
  request 401 GET "$ds?projectId=$missing" ''
  request 401 GET "$ds/$missing" ''
  request 401 GET "$ds/data-source-name/x?projectId=$missing" ''
  request 401 GET "$ds/$missing/resources" ''
  request 401 GET "$ds/$missing/scans" ''
  request 401 GET "$ds/$missing/resources-dashboard" ''
  request 401 GET "$ds/$missing/scans-dashboard" ''
  request 401 DELETE "$ds/$missing" ''
  request 401 DELETE "$ds/$missing/resources/$missing" ''
done

ss=/api/v1/secret-scanning
request 401 POST "$ss/create-installation-session/organization" '' '{"organizationId":"x"}'
request 401 GET "$ss/installation-status/organization/$missing" ''
request 401 GET "$ss/organization/$missing/risks" ''
request 401 GET "$ss/organization/$missing/risks/export" ''
request 401 POST "$ss/organization/$missing/risks/$missing/status" '' '{"status":"UNRESOLVED"}'

ht=/api/v1/honey-tokens
request 401 GET "$ht/limits?projectId=$missing" ''
request 401 GET "$ht/$missing" ''
request 401 GET "$ht/$missing/events" ''

[[ -n ${SS_TOKEN-} ]] || exit 0
: "${SS_ORG_ID:?set the organization ID of the token}"
: "${SS_PROJECT_ID:?set a secret scanning project ID}"
: "${SS_SECRETS_PROJECT_ID:?set a secret manager project ID}"
token=$SS_TOKEN
for type in github gitlab bitbucket; do
  ds=/api/v2/secret-scanning/data-sources/$type
  request 200 GET "$ds?projectId=$SS_PROJECT_ID" "$token"
  request 404 GET "$ds/$missing" "$token"
  request 404 GET "$ds/data-source-name/missing?projectId=$SS_PROJECT_ID" "$token"
  request 404 GET "$ds/$missing/resources" "$token"
  request 404 GET "$ds/$missing/scans" "$token"
  request 422 GET "$ds/not-a-uuid" "$token"
done
request 200 GET "$ss/installation-status/organization/$SS_ORG_ID" "$token"
request 200 GET "$ss/organization/$SS_ORG_ID/risks" "$token"
request 200 GET "$ss/organization/$SS_ORG_ID/risks?limit=5&orderDirection=asc&resolvedStatus=unresolved&repositoryNames=a,b" "$token"
request 422 GET "$ss/organization/$SS_ORG_ID/risks?limit=0" "$token"
request 200 GET "$ss/organization/$SS_ORG_ID/risks/export" "$token"
request 422 POST "$ss/organization/$SS_ORG_ID/risks/$missing/status" "$token" '{"status":"NOPE"}'
request 400 POST "$ss/organization/$SS_ORG_ID/risks/$missing/status" "$token" '{"status":"UNRESOLVED"}'
request 403 GET "$ss/organization/$missing/risks" "$token"
request 404 GET "$ht/$missing" "$token"
request 404 GET "$ht/$missing/events" "$token"
request 422 GET "$ht/$missing/events?limit=101" "$token"
request 422 GET "$ht/not-a-uuid" "$token"
