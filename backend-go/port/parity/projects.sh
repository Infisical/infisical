#!/usr/bin/env bash
# Run against shadowdiff with a shared fixture project and user IDs in both databases.
# The writer is a project admin, the viewer is a project viewer, and the receiver has direct membership.
set -euo pipefail

if [[ ${1:-} == org-admin ]]; then
  exec bash "$(dirname "$0")/projects-org-admin.sh"
fi

: "${PROJECT_ID:?fixture project ID}"
: "${RECEIVER_ID:?direct project member ID}"
: "${WRITER_JWT:?fixture admin JWT}"
: "${VIEWER_JWT:?fixture viewer JWT}"
: "${WRITER_ID:?fixture admin user ID}"
: "${TS_DB_URI:?TypeScript shadow database}"
: "${GO_DB_URI:?Go shadow database}"

base=${SHADOW_URL:-http://127.0.0.1:8080}
missing_id=00000000-0000-4000-8000-000000000001
path="/api/v1/workspace/$PROJECT_ID/key"
body=$(mktemp)
trap 'rm -f "$body"' EXIT

send() {
  local label=$1 target=$2 token=$3 payload=$4 expected=$5 status
  local -a headers=(-H 'Content-Type: application/json')
  if [[ -n $token ]]; then
    headers+=(-H "Authorization: Bearer $token")
  fi
  status=$(curl -sS -o "$body" -w '%{http_code}' "${headers[@]}" --data "$payload" "$base$target")
  printf '%s: %s\n' "$label" "$status"
  if [[ $status != "$expected" ]]; then
    jq -c '{error, statusCode, message}' "$body" >&2
    return 1
  fi
}

payload() {
  jq -nc --arg receiver "$1" --arg encrypted "$2" '{key:{userId:$receiver,nonce:" fixture-nonce ",encryptedKey:$encrypted}}'
}

read_keys() {
  psql "$1" -XqAt -v ON_ERROR_STOP=1 -v project="$PROJECT_ID" -v key="$2" <<'SQL'
SELECT jsonb_build_array("receiverId", "senderId", "encryptedKey", nonce)
FROM project_keys
WHERE "projectId" = :'project' AND "encryptedKey" = :'key';
SQL
}

key="shadow-project-key-$(date +%s)-$$"
rejected_key="$key-rejected"
send 'happy path' "$path" "$WRITER_JWT" "$(payload "$RECEIVER_ID" " $key ")" 200
jq -e '.message == "Successfully uploaded key to workspace"' "$body" >/dev/null
send 'missing token' "$path" '' "$(payload "$RECEIVER_ID" "$rejected_key")" 401
send 'wrong actor' "$path" "$VIEWER_JWT" "$(payload "$RECEIVER_ID" "$rejected_key")" 403
send 'invalid body' "$path" "$WRITER_JWT" '{"key":{"nonce":null}}' 422
send 'receiver not a project member' "$path" "$WRITER_JWT" "$(payload "$missing_id" "$rejected_key")" 400
send 'project not found' "/api/v1/workspace/$missing_id/key" "$WRITER_JWT" "$(payload "$RECEIVER_ID" "$rejected_key")" 404

# The HTTP read belongs to the deprecated v2 router; compare the committed rows directly.
for db in "$TS_DB_URI" "$GO_DB_URI"; do
  [[ $(read_keys "$db" "$key" | jq -cs length) == 1 ]]
  read_keys "$db" "$key" | jq -e --arg receiver "$RECEIVER_ID" --arg sender "$WRITER_ID" --arg key "$key" \
    '. == [$receiver,$sender,$key,"fixture-nonce"]' >/dev/null
  [[ -z $(read_keys "$db" "$rejected_key") ]]
done
printf 'committed row and rejection state match\n'
