#!/usr/bin/env bash
set -euo pipefail
base=${SHADOW_URL:-http://127.0.0.1:8080}/api/v1
org=/email-domains
admin=/admin/email-domain-management/domains
missing=00000000-0000-4000-8000-000000000001

request() {
  local want=$1 method=$2 path=$3 token=$4 body=${5-} result
  local -a args=(-sS --max-time 30 -X "$method" -w $'\n%{http_code}')
  [[ -z "$token" ]] || args+=(-H "Authorization: Bearer $token")
  [[ -z "$body" ]] || args+=(-H 'Content-Type: application/json' --data "$body")
  result=$(curl "${args[@]}" "$base$path")
  if [[ ${result##*$'\n'} != "$want" ]]; then
    printf '%s %s: expected %s, got %s\n' "$method" "$path" "$want" "${result##*$'\n'}" >&2
    return 1
  fi
  printf '%s\n' "${result%$'\n'*}"
}

request 401 GET "$org" '' >/dev/null
request 401 POST "$org" '' '{}' >/dev/null
request 401 POST "$org/$missing/verify" '' >/dev/null
request 401 DELETE "$org/$missing" '' >/dev/null
request 401 GET "$admin" '' >/dev/null
request 401 POST "$admin" '' '{}' >/dev/null
request 401 DELETE "$admin/$missing" '' >/dev/null
[[ ${EMAILDOMAIN_REJECTIONS_ONLY:-0} != 1 ]] || exit 0

: "${EMAILDOMAIN_ADMIN_TOKEN:?set a licensed org-scoped super-admin JWT}"
: "${EMAILDOMAIN_MEMBER_TOKEN:?set an org-scoped non-admin JWT}"
: "${EMAILDOMAIN_ORG_ID:?set the target org ID}"
: "${EMAILDOMAIN_TEST_DOMAIN:?set a domain you control for TXT verification}"
: "${EMAILDOMAIN_SET_TXT:?set a local executable that publishes TXT; argv: name and value}"
token=$EMAILDOMAIN_ADMIN_TOKEN
member=$EMAILDOMAIN_MEMBER_TOKEN
domain=$EMAILDOMAIN_TEST_DOMAIN
request 200 GET "$org" "$token" >/dev/null
request 403 POST "$org" "$member" '{"domain":"example.org"}' >/dev/null
request 403 GET "$admin" "$member" >/dev/null
request 422 POST "$org" "$token" '{}' >/dev/null
request 404 DELETE "$org/$missing" "$token" >/dev/null
request 404 POST "$org/$missing/verify" "$token" >/dev/null
request 404 DELETE "$admin/$missing" "$token" >/dev/null

payload=$(python3 -c 'import json,sys; print(json.dumps({"domain":sys.argv[1]}))' "$domain")
created=$(request 200 POST "$org" "$token" "$payload")
id=$(python3 -c 'import json,sys; print(json.load(sys.stdin)["emailDomain"]["id"])' <<<"$created")
request 400 POST "$org" "$token" "$payload" >/dev/null
request 200 GET "$org" "$token" |
  python3 -c 'import json,sys; assert any(i["id"] == sys.argv[1] and i["status"] == "pending" for i in json.load(sys.stdin)["emailDomains"])' "$id"
request 400 POST "$org/$id/verify" "$token" >/dev/null
mapfile -t txt < <(python3 -c 'import json,sys; r=json.load(sys.stdin)["emailDomain"]["verificationRecord"]; print(r["name"]); print(r["value"])' <<<"$created")
"$EMAILDOMAIN_SET_TXT" "${txt[0]}" "${txt[1]}"
request 200 POST "$org/$id/verify" "$token" >/dev/null
request 409 POST "$org/$id/verify" "$token" >/dev/null
request 200 GET "$org" "$token" |
  python3 -c 'import json,sys; assert any(i["id"] == sys.argv[1] and i["status"] == "verified" for i in json.load(sys.stdin)["emailDomains"])' "$id"
request 200 DELETE "$org/$id" "$token" >/dev/null
request 200 GET "$org" "$token" |
  python3 -c 'import json,sys; assert all(i["id"] != sys.argv[1] for i in json.load(sys.stdin)["emailDomains"])' "$id"

payload=$(python3 -c 'import json,sys; print(json.dumps({"orgId":sys.argv[1],"domain":sys.argv[2]}))' "$EMAILDOMAIN_ORG_ID" "$domain")
created=$(request 200 POST "$admin" "$token" "$payload")
id=$(python3 -c 'import json,sys; r=json.load(sys.stdin)["emailDomain"]; assert r["status"]=="verified" and r["verificationMethod"]=="admin"; print(r["id"])' <<<"$created")
request 200 GET "$admin" "$token" >/dev/null
request 200 DELETE "$admin/$id" "$token" >/dev/null
request 404 DELETE "$admin/$id" "$token" >/dev/null
