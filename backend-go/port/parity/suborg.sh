#!/usr/bin/env bash
set -euo pipefail

# Provide tokens accepted by both local shadow backends for the same licensed root org:
# an admin, a different admin who isn't in the new sub-org, and a member lacking sub-org write permissions.
# Set SUBORG_REJECTIONS_ONLY=1 to check unauthenticated requests without those fixtures.
base=${SHADOW_URL:-http://127.0.0.1:8080}/api/v1/sub-organizations
missing=00000000-0000-4000-8000-000000000001
slug="shadow-suborg-$(date +%s)-$$"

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
  printf '%s\n' "${response%$'\n'*}"
}

request 401 GET '' '' >/dev/null
request 401 POST '' '' '{"name":"No token"}' >/dev/null
request 401 PATCH "/$missing" '' '{"name":"No token"}' >/dev/null
request 401 POST "/$missing/memberships" '' >/dev/null
request 401 DELETE "/$missing" '' >/dev/null
[[ ${SUBORG_REJECTIONS_ONLY:-0} != 1 ]] || exit 0

: "${SUBORG_ADMIN_TOKEN:?set an org-scoped admin token}"
: "${SUBORG_JOINER_TOKEN:?set a second org-scoped admin token}"
: "${SUBORG_MEMBER_TOKEN:?set an org-scoped member token without sub-org write permissions}"
admin=$SUBORG_ADMIN_TOKEN
joiner=$SUBORG_JOINER_TOKEN
member=$SUBORG_MEMBER_TOKEN

request 422 POST '' "$admin" '{"name":""}' >/dev/null
request 422 GET '?limit=0' "$admin" >/dev/null
request 403 POST '' "$member" '{"name":"No permission"}' >/dev/null
request 400 PATCH "/$missing" "$admin" '{"name":"Missing"}' >/dev/null
request 400 POST "/$missing/memberships" "$admin" >/dev/null
request 400 DELETE "/$missing" "$admin" >/dev/null

created=$(request 200 POST '' "$admin" "{\"name\":\"$slug\",\"slug\":\"$slug\"}")
id=$(python3 -c 'import json,sys; print(json.load(sys.stdin)["organization"]["id"])' <<<"$created")
request 400 POST '' "$admin" "{\"name\":\"Duplicate\",\"slug\":\"$slug\"}" >/dev/null
request 403 PATCH "/$id" "$member" '{"name":"No permission"}' >/dev/null
request 403 POST "/$id/memberships" "$member" >/dev/null
request 403 DELETE "/$id" "$member" >/dev/null
request 422 PATCH "/$id" "$admin" '{}' >/dev/null
request 200 GET "?search=$slug" "$admin" |
  python3 -c 'import json,sys; page=json.load(sys.stdin); assert any(o["id"] == sys.argv[1] for o in page["organizations"])' "$id"
request 200 PATCH "/$id" "$admin" "{\"name\":\"$slug-renamed\"}" >/dev/null
request 200 POST "/$id/memberships" "$joiner" >/dev/null
request 400 POST "/$id/memberships" "$joiner" >/dev/null
request 200 GET "?search=$slug&isAccessible=true" "$joiner" |
  python3 -c 'import json,sys; page=json.load(sys.stdin); assert any(o["id"] == sys.argv[1] for o in page["organizations"])' "$id"
request 200 DELETE "/$id" "$admin" >/dev/null
request 200 GET "?search=$slug" "$admin" |
  python3 -c 'import json,sys; page=json.load(sys.stdin); assert not page["organizations"] and page["totalCount"] == 0'
