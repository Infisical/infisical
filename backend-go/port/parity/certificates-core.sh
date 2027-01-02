#!/usr/bin/env bash
set -euo pipefail

# Runs against the shadowdiff proxy. Without tokens only the unauthenticated rejections run.
# CERT_ADMIN_TOKEN: a JWT or identity token of a cert-manager project admin in the same org as CERT_ID.
# CERT_OTHER_ORG_TOKEN: a token from another organization (the certificate must look missing to it).
# CERT_ID / CERT_SERIAL: an issued certificate with a stored private key, present on both backends.
root=${SHADOW_URL:-http://127.0.0.1:8080}
v1=$root/api/v1/cert-manager/certificates
deprecated=$root/api/v1/pki/certificates
v3=$root/api/v3/pki/certificates
missing=00000000-0000-4000-8000-000000000002

request() {
  local status=$1 method=$2 url=$3 token=$4 body=${5-} response
  local -a args=(-sS --max-time 30 -X "$method" -w $'\n%{http_code}')
  [[ -z "$token" ]] || args+=(-H "Authorization: Bearer $token")
  [[ -z "$body" ]] || args+=(-H 'Content-Type: application/json' --data "$body")
  response=$(curl "${args[@]}" "$url")
  if [[ ${response##*$'\n'} != "$status" ]]; then
    printf '%s %s: expected %s, got %s\n' "$method" "$url" "$status" "${response##*$'\n'}" >&2
    return 1
  fi
  printf '%s\n' "${response%$'\n'*}"
}

for path in "/$missing" "/$missing/private-key" "/$missing/bundle" "/$missing/certificate"; do
  request 401 GET "$v1$path" '' >/dev/null
done
for path in /abc /abc/private-key /abc/bundle /abc/certificate; do
  request 401 GET "$deprecated$path" '' >/dev/null
done
request 401 POST "$v1/search" '' '{}' >/dev/null
request 401 POST "$v1/issue-certificate" '' '{}' >/dev/null
request 401 DELETE "$v1/$missing" '' >/dev/null
request 401 POST "$v3/issue-certificate" '' '{}' >/dev/null
[[ -n ${CERT_ADMIN_TOKEN-} ]] || exit 0

admin=$CERT_ADMIN_TOKEN
request 422 GET "$v1/not-a-uuid" "$admin" >/dev/null
for path in "/$missing" "/$missing/private-key" "/$missing/bundle" "/$missing/certificate"; do
  request 404 GET "$v1$path" "$admin" >/dev/null
done
request 404 GET "$deprecated/00ff00ff" "$admin" >/dev/null
[[ -n ${CERT_ID-} ]] || exit 0

request 200 GET "$v1/$CERT_ID" "$admin" >/dev/null
request 200 GET "$v1/$CERT_ID?includeDeleted=true" "$admin" >/dev/null
request 200 GET "$v1/$CERT_ID/certificate" "$admin" >/dev/null
request 200 GET "$v1/$CERT_ID/bundle" "$admin" >/dev/null
request 200 GET "$v1/$CERT_ID/private-key" "$admin" >/dev/null
if [[ -n ${CERT_SERIAL-} ]]; then
  request 200 GET "$deprecated/$CERT_SERIAL" "$admin" >/dev/null
  request 200 GET "$deprecated/$CERT_SERIAL/certificate" "$admin" >/dev/null
  request 200 GET "$deprecated/$CERT_SERIAL/bundle" "$admin" >/dev/null
  request 200 GET "$deprecated/$CERT_SERIAL/private-key" "$admin" >/dev/null
fi
if [[ -n ${CERT_OTHER_ORG_TOKEN-} ]]; then
  request 404 GET "$v1/$CERT_ID" "$CERT_OTHER_ORG_TOKEN" >/dev/null
  request 404 GET "$v1/$CERT_ID/private-key" "$CERT_OTHER_ORG_TOKEN" >/dev/null
fi
echo "certificates-core parity requests done"
