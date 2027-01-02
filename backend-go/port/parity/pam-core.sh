#!/usr/bin/env bash
set -euo pipefail
base=${SHADOW_URL:-http://127.0.0.1:8080}/api/v1/pam

request() {
  local status=$1 method=$2 path=$3 token=${4-} body=${5-} result
  local -a args=(-sS --max-time 30 -X "$method" -w $'\n%{http_code}')
  [[ -z "$token" ]] || args+=(-H "Authorization: Bearer $token")
  [[ -z "$body" ]] || args+=(-H 'Content-Type: application/json' --data "$body")
  result=$(curl "${args[@]}" "$base/$path")
  if [[ ${result##*$'\n'} != "$status" ]]; then
    printf '%s %s: expected %s, got %s\n' "$method" "$path" "$status" "${result##*$'\n'}" >&2
    return 1
  fi
  printf '%s\n' "${result%$'\n'*}"
}

missing=00000000-0000-0000-0000-000000000001
for path in project roles folders memberships/capabilities memberships/users memberships/groups memberships/identities \
  "folders/$missing/users" "folders/$missing/groups" "folders/$missing/identities" \
  "accounts/$missing/users" "accounts/$missing/groups" "accounts/$missing/identities"; do
  request 401 GET "$path" >/dev/null
done
request 401 POST memberships/users '' '{"userIds":[],"role":"member"}' >/dev/null
request 401 DELETE "folders/$missing/users/$missing" >/dev/null

: "${PAM_USER_TOKEN:?use an org-scoped user JWT from shadow setup}"
request 200 GET project "$PAM_USER_TOKEN" | python3 -c 'import json,sys; assert json.load(sys.stdin)["projectId"]'
request 200 GET memberships/capabilities "$PAM_USER_TOKEN" |
  python3 -c 'import json,sys; d=json.load(sys.stdin); assert set(d)=={"isProductAdmin","isResourceAdmin","canViewSessions","canViewAuditLogs"}'
request 200 GET memberships/users "$PAM_USER_TOKEN" | python3 -c 'import json,sys; assert isinstance(json.load(sys.stdin)["members"], list)'
request 422 POST memberships/users "$PAM_USER_TOKEN" '{"userIds":[],"role":"owner"}' >/dev/null
request 422 PATCH "memberships/users/$missing" "$PAM_USER_TOKEN" '{"role":"owner"}' >/dev/null
request 404 GET "folders/$missing/users" "$PAM_USER_TOKEN" |
  python3 -c "import json,sys; assert json.load(sys.stdin)['message']==\"Folder with ID '$missing' not found\""
request 404 GET "accounts/$missing/users" "$PAM_USER_TOKEN" |
  python3 -c "import json,sys; assert json.load(sys.stdin)['message']==\"Account with ID '$missing' not found\""
request 422 POST "folders/$missing/users/$missing" "$PAM_USER_TOKEN" '{"role":"custom"}' >/dev/null
