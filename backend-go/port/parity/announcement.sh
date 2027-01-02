#!/usr/bin/env bash
set -euo pipefail
base=${SHADOW_URL:-http://127.0.0.1:8080}/api/v1/announcement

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

request 401 GET recent >/dev/null
request 401 POST seen '' '{"announcementId":"unseen"}' >/dev/null
request 404 GET assets/missing.png | python3 -c 'import json,sys; assert json.load(sys.stdin)["message"]=="Asset not found"'
request 404 GET assets/not.valid.png >/dev/null
[[ $(curl -sS --max-time 30 -I -o /dev/null -w '%{http_code}' "$base/recent") == 401 ]]

if [[ -n ${ANNOUNCEMENT_ASSET:-} ]]; then
  curl -fsS --max-time 30 -D - "$base/assets/$ANNOUNCEMENT_ASSET" -o /dev/null |
    awk 'tolower($0) ~ /^cache-control: public, max-age=31536000, immutable/ {cache=1} tolower($0) ~ /^x-content-type-options: nosniff/ {nosniff=1} END{exit !(cache && nosniff)}'
  request 200 GET "assets/${ANNOUNCEMENT_ASSET/./%2E}" >/dev/null
  request 404 GET "assets/${ANNOUNCEMENT_ASSET/./%252E}" >/dev/null
  [[ $(curl -sS --max-time 30 -I -o /dev/null -w '%{http_code}' "$base/assets/$ANNOUNCEMENT_ASSET") == 200 ]]
fi
[[ ${ANNOUNCEMENT_PUBLIC_ONLY:-0} != 1 ]] || exit 0
: "${ANNOUNCEMENT_USER_TOKEN:?use an org-scoped user JWT from shadow setup}"
: "${ANNOUNCEMENT_IDENTITY_TOKEN:?use an identity access token from shadow setup}"
request 403 GET recent "$ANNOUNCEMENT_IDENTITY_TOKEN" >/dev/null
request 200 GET recent "$ANNOUNCEMENT_USER_TOKEN" >/dev/null
request 422 POST seen "$ANNOUNCEMENT_USER_TOKEN" '{"announcementId":""}' >/dev/null
request 200 POST seen "$ANNOUNCEMENT_USER_TOKEN" '{"announcementId":"shadow-announcement"}' |
  python3 -c 'import json,sys; assert json.load(sys.stdin)["lastSeenAnnouncementId"]=="shadow-announcement"'
request 200 GET recent "$ANNOUNCEMENT_USER_TOKEN" |
  python3 -c 'import json,sys; assert json.load(sys.stdin)["lastSeenAnnouncementId"]=="shadow-announcement"'
