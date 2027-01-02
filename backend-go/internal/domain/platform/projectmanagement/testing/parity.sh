#!/usr/bin/env bash
set -euo pipefail

: "${PROJECT_ID:?fixture project ID}"
: "${WRITER_JWT:?org and project admin JWT}"
: "${VIEWER_JWT:?org member and project viewer JWT}"
base=${SHADOW_URL:-http://127.0.0.1:8080}/api/v1/projects
missing=00000000-0000-4000-8000-000000000001
body=$(mktemp)
trap 'rm -f "$body"' EXIT

get() {
  local path=$1 token=$2 expected=$3 status
  local -a headers=()
  if [[ -n $token ]]; then
    headers=(-H "Authorization: Bearer $token")
  fi
  status=$(curl -sS -o "$body" -w '%{http_code}' "${headers[@]}" "$base$path")
  printf '%s: %s\n' "$path" "$status"
  if [[ $status != "$expected" ]]; then
    jq -c '{error, statusCode, message}' "$body" >&2
    return 1
  fi
}

get '?includeRoles=true' "$WRITER_JWT" 200
jq -e --arg id "$PROJECT_ID" '.projects[] | select(.id == $id) | any(.roles[]; .slug == "admin")' "$body" >/dev/null
get '?includeRoles=true' "$VIEWER_JWT" 403
get '?includeRoles=true' '' 401
get '?includeRoles=false' "$VIEWER_JWT" 200
jq -e 'all(.projects[]; has("roles") | not)' "$body" >/dev/null
get "/$PROJECT_ID/permissions" "$WRITER_JWT" 200
jq -e '.data | (.memberships | length > 0) and (.permissions | length > 0)' "$body" >/dev/null
get "/$PROJECT_ID/permissions" "$VIEWER_JWT" 200
get "/$PROJECT_ID/permissions" '' 401
get "/$missing/permissions" "$WRITER_JWT" 404
