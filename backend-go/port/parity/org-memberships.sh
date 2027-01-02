#!/usr/bin/env bash
set -euo pipefail
base=${SHADOW_URL:-http://127.0.0.1:8080}/api/v1
org=${INVITE_ORG_ID:-00000000-0000-4000-8000-000000000001}
group=${UNLINK_GROUP_ID:-00000000-0000-4000-8000-000000000002}
email=${INVITEE_EMAIL:-does-not-exist@example.org}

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

signup=$(jq -nc --arg email "$email" --arg org "$org" '{inviteeEmails:[$email],organizationId:$org}')
resend=$(jq -nc --arg id "${INVITE_MEMBERSHIP_ID:-00000000-0000-4000-8000-000000000003}" '{membershipId:$id}')
verify=$(jq -nc --arg org "$org" '{email:"does-not-exist@example.org",organizationId:$org,code:"wrong"}')
request 401 POST invite-org/signup '' "$signup" >/dev/null
request 401 POST invite-org/signup-resend '' "$resend" >/dev/null
request 404 POST invite-org/verify '' "$verify" >/dev/null
request 401 DELETE "organizations/memberships/groups/$group" >/dev/null

[[ ${ORG_MEMBERSHIPS_PUBLIC_ONLY:-0} != 1 ]] || exit 0
: "${INVITE_ROOT_TOKEN:?use a root org JWT from paired fixtures}"
: "${INVITE_MEMBERSHIP_ID:?use a preexisting pending invitation from paired fixtures}"
: "${INVITEE_EMAIL:?use the pending invitation email from paired fixtures}"
: "${INVITE_FRESH_EMAIL:?use an email not already invited to the root org}"
: "${UNLINK_CHILD_TOKEN:?use a child org JWT from paired fixtures}"
: "${UNLINK_GROUP_ID:?use a root group linked to the child org in both databases}"
fresh=$(jq -nc --arg email "$INVITE_FRESH_EMAIL" --arg org "$org" '{inviteeEmails:[$email],organizationId:$org}')
request 422 POST invite-org/signup "$INVITE_ROOT_TOKEN" '{}' >/dev/null
request 422 POST invite-org/signup-resend "$INVITE_ROOT_TOKEN" '{}' >/dev/null
request 422 POST invite-org/verify '' '{}' >/dev/null
missing=$(jq -nc '{membershipId:"00000000-0000-4000-8000-000000000003"}')
request 404 POST invite-org/signup-resend "$INVITE_ROOT_TOKEN" "$missing" >/dev/null
request 200 POST invite-org/signup "$INVITE_ROOT_TOKEN" "$fresh" | jq -e '.message|startswith("Send an invite link")' >/dev/null
request 200 POST invite-org/signup "$INVITE_ROOT_TOKEN" "$fresh" | jq -e 'has("completeInviteLinks")|not' >/dev/null
resent=$(request 200 POST invite-org/signup-resend "$INVITE_ROOT_TOKEN" "$resend")
code=$(jq -er '.signupToken.link | capture("token=(?<code>[^&]+)").code' <<<"$resent")
verify=$(jq -nc --arg email "$email" --arg org "$org" --arg code "$code" '{email:$email,organizationId:$org,code:$code}')
request 200 POST invite-org/verify '' "$verify" >/dev/null
request 400 POST invite-org/verify '' "$verify" >/dev/null
request 200 DELETE "organizations/memberships/groups/$group" "$UNLINK_CHILD_TOKEN" >/dev/null
request 400 DELETE "organizations/memberships/groups/$group" "$UNLINK_CHILD_TOKEN" >/dev/null
