#!/usr/bin/env bash
# Parity for the pki-applications unit through shadowdiff. Without a token it checks the
# authentication refusals of every owned route. With PKI_APP_TOKEN (an org-scoped JWT of a Certificate
# Manager project admin in both databases) it also runs create, read, list, update, profile and
# delete flows with their rejections.
set -euo pipefail
base=${SHADOW_URL:-http://127.0.0.1:8080}/api/v1/cert-manager
apps=/applications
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

while read -r method path; do
  request 401 "$method" "$path" '' >/dev/null
done <<ROUTES
POST $apps
GET $apps
GET $apps/$missing
GET $apps/by-name/web
GET $apps/$missing/permissions
PATCH $apps/$missing
DELETE $apps/$missing
GET $apps/$missing/profiles
POST $apps/$missing/profiles
DELETE $apps/$missing/profiles/$missing
GET $apps/$missing/users
POST $apps/$missing/users
PATCH $apps/$missing/users/$missing
DELETE $apps/$missing/users/$missing
GET $apps/$missing/identities
POST $apps/$missing/identities/$missing
GET $apps/$missing/groups
POST $apps/$missing/groups/$missing
GET $apps/$missing/alerts
POST $apps/$missing/alerts
GET $apps/$missing/profiles/$missing/enrollment
PUT $apps/$missing/profiles/$missing/enrollment/api
GET /resource-access/me
ROUTES
printf 'authentication refusals match\n'
[[ -n ${PKI_APP_TOKEN:-} ]] || exit 0

token=$PKI_APP_TOKEN
name="parity-$(date +%s)"
created=$(request 200 POST "$apps" "$token" "{\"name\":\"$name\",\"description\":\"parity\"}")
id=$(jq -r .application.id <<<"$created")
request 400 POST "$apps" "$token" "{\"name\":\"$name\"}" >/dev/null
request 422 POST "$apps" "$token" '{"name":"Not A Slug"}' >/dev/null
request 400 POST "$apps" "$token" "{\"name\":\"other-$name\",\"profileIds\":[\"$missing\"]}" >/dev/null
request 200 GET "$apps/$id" "$token" | jq -e --arg name "$name" '.application.name == $name' >/dev/null
request 200 GET "$apps/by-name/$name" "$token" | jq -e --arg id "$id" '.application.id == $id' >/dev/null
request 404 GET "$apps/$missing" "$token" >/dev/null
request 404 GET "$apps/by-name/nope-$name" "$token" >/dev/null
request 200 GET "$apps?search=$name&orderBy=name&orderDirection=asc" "$token" | jq -e '.total == 1 and .applications[0].isMember' >/dev/null
request 422 GET "$apps?limit=0" "$token" >/dev/null
request 200 GET "$apps/$id/permissions" "$token" >/dev/null
request 422 PATCH "$apps/$id" "$token" '{}' >/dev/null
request 200 PATCH "$apps/$id" "$token" '{"description":null}' | jq -e '.application.description == null' >/dev/null
request 200 GET "$apps/$id/profiles" "$token" | jq -e '.profiles == []' >/dev/null
request 400 POST "$apps/$id/profiles" "$token" "{\"profileIds\":[\"$missing\"]}" >/dev/null
request 404 DELETE "$apps/$id/profiles/$missing" "$token" >/dev/null
request 200 DELETE "$apps/$id" "$token" >/dev/null
request 404 GET "$apps/$id" "$token" >/dev/null
printf 'application flows match\n'
