#!/usr/bin/env bash
set -euo pipefail

: "${PROJECT_ID:?fixture project ID}"
: "${WRITER_JWT:?organization admin JWT}"
: "${VIEWER_JWT:?ordinary organization member JWT}"
: "${WRITER_ID:?organization admin user ID}"
: "${TS_DB_URI:?TypeScript shadow database}"
: "${GO_DB_URI:?Go shadow database}"

base=${SHADOW_URL:-http://127.0.0.1:8080}
path=/api/v1/organization-admin/projects
grant="$path/$PROJECT_ID/grant-admin-access"
body=$(mktemp)
trap 'rm -f "$body"' EXIT

send() {
  local method=$1 target=$2 token=$3 expected=$4 status
  local -a headers=()
  if [[ -n $token ]]; then
    headers=(-H "Authorization: Bearer $token")
  fi
  status=$(curl -sS -o "$body" -w '%{http_code}' -X "$method" "${headers[@]}" "$base$target")
  printf '%s %s: %s\n' "$method" "$target" "$status"
  if [[ $status != "$expected" ]]; then
    jq -c '{error, statusCode, message}' "$body" >&2
    return 1
  fi
}

read_roles() {
  psql "$1" -XqAt -v ON_ERROR_STOP=1 -v project="$PROJECT_ID" -v actor="$2" <<'SQL'
SELECT r.role FROM memberships m
JOIN membership_roles r ON r."membershipId" = m.id
WHERE m.scope = 'project' AND m."scopeProjectId" = :'project' AND m."actorUserId" = :'actor'
ORDER BY r.role;
SQL
}

ts_before=$(read_roles "$TS_DB_URI" "$WRITER_ID")
go_before=$(read_roles "$GO_DB_URI" "$WRITER_ID")
[[ $ts_before == "$go_before" ]]
send GET "$path" "$WRITER_JWT" 200
jq -e --arg id "$PROJECT_ID" 'any(.projects[]; .id == $id)' "$body" >/dev/null
send GET "$path?offset=99999" "$WRITER_JWT" 200
jq -e '. == {"projects":[],"count":0}' "$body" >/dev/null
send GET "$path?limit=101" "$WRITER_JWT" 422
send GET "$path" '' 401
send GET "$path" "$VIEWER_JWT" 403
send POST "$grant" '' 401
send POST "$grant" "$VIEWER_JWT" 403
send POST "$path/00000000-0000-4000-8000-000000000001/grant-admin-access" "$WRITER_JWT" 404
[[ $(read_roles "$TS_DB_URI" "$WRITER_ID") == "$ts_before" ]]
[[ $(read_roles "$GO_DB_URI" "$WRITER_ID") == "$go_before" ]]

for _ in 1 2; do
  send POST "$grant" "$WRITER_JWT" 200
  jq -e --arg project "$PROJECT_ID" --arg user "$WRITER_ID" \
    '.membership | .projectId == $project and .userId == $user and (has("roles") | not)' "$body" >/dev/null
done
[[ $(read_roles "$TS_DB_URI" "$WRITER_ID") == admin ]]
[[ $(read_roles "$GO_DB_URI" "$WRITER_ID") == admin ]]
send GET "$path" "$WRITER_JWT" 200
