#!/usr/bin/env bash
set -euo pipefail

# Tokens and project ID must work on both local shadow backends.
# The plan must include IP allowlisting and the member must have read-only project access.
base=${SHADOW_URL:-http://127.0.0.1:8080}/api/v1/projects/${TRUSTEDIP_PROJECT_ID:-00000000-0000-4000-8000-000000000001}/trusted-ips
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
  printf '%s\n' "${response%$'\n'*}"
}

request 401 GET '' '' >/dev/null
request 401 POST '' '' '{"ipAddress":"192.0.2.9","isActive":true}' >/dev/null
request 401 PATCH "/$missing" '' '{"ipAddress":"192.0.2.9"}' >/dev/null
request 401 DELETE "/$missing" '' >/dev/null
[[ ${TRUSTEDIP_REJECTIONS_ONLY:-0} != 1 ]] || exit 0

: "${TRUSTEDIP_PROJECT_ID:?set a project ID}"
: "${TRUSTEDIP_ADMIN_TOKEN:?set a project admin JWT}"
: "${TRUSTEDIP_MEMBER_TOKEN:?set a read-only member JWT}"
admin=$TRUSTEDIP_ADMIN_TOKEN
member=$TRUSTEDIP_MEMBER_TOKEN
request 200 GET '' "$member" >/dev/null
request 422 POST '' "$admin" '{"ipAddress":"192.0.2.9"}' >/dev/null
request 400 POST '' "$admin" '{"ipAddress":"192.0.2.9/33","isActive":true}' >/dev/null
request 403 POST '' "$member" '{"ipAddress":"192.0.2.9","isActive":true}' >/dev/null
request 500 PATCH "/$missing" "$admin" '{"ipAddress":"192.0.2.9"}' >/dev/null
request 500 DELETE "/$missing" "$admin" >/dev/null

created=$(request 200 POST '' "$admin" '{"ipAddress":"192.0.2.9/24","isActive":false,"comment":"shadowdiff"}')
id=$(python3 -c 'import json,sys; print(json.load(sys.stdin)["trustedIp"]["id"])' <<<"$created")
request 403 PATCH "/$id" "$member" '{"ipAddress":"2001:db8::1"}' >/dev/null
request 403 DELETE "/$id" "$member" >/dev/null
request 422 PATCH "/$id" "$admin" '{}' >/dev/null
request 200 GET '' "$member" |
  python3 -c 'import json,sys; assert any(i["id"] == sys.argv[1] and i["prefix"] == 24 for i in json.load(sys.stdin)["trustedIps"])' "$id"
request 200 PATCH "/$id" "$admin" '{"ipAddress":"2001:db8::1"}' >/dev/null
request 200 GET '' "$member" |
  python3 -c 'import json,sys; assert any(i["id"] == sys.argv[1] and i["ipAddress"] == "2001:db8::1" and i["prefix"] is None for i in json.load(sys.stdin)["trustedIps"])' "$id"
request 200 DELETE "/$id" "$admin" >/dev/null
request 200 GET '' "$member" |
  python3 -c 'import json,sys; assert all(i["id"] != sys.argv[1] for i in json.load(sys.stdin)["trustedIps"])' "$id"
