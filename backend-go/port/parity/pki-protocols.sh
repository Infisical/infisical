#!/usr/bin/env bash
set -euo pipefail

# Sends the unauthenticated and not-found paths of the ACME, EST, SCEP and Microsoft autoenrollment routes through
# the shadowdiff proxy; mismatches land in its diffs.jsonl.
base=${SHADOW_URL:-http://127.0.0.1:8080}
missing=00000000-0000-4000-8000-000000000002

send() {
  local method=$1 path=$2 type=${3-} body=${4-}
  local -a args=(-sS --max-time 30 -o /dev/null -w '%{http_code}' -X "$method")
  [[ -z "$type" ]] || args+=(-H "Content-Type: $type")
  [[ -z "$body" ]] || args+=(--data-binary "$body")
  printf '%s %s %s\n' "$(curl "${args[@]}" "$base$path")" "$method" "$path"
}

scep=/scep/$missing/pkiclient.exe
send GET "$scep?operation=GetCACaps"
send GET "$scep?operation=GetCACert"
send GET "$scep?operation=PKIOperation&message=AAAA"
send GET "$scep?operation=Nope"
send GET "$scep"
send POST "$scep?operation=PKIOperation" application/x-pki-message 0
send POST "/scep/$missing/challenge"
send POST "/scep/applications/$missing/profiles/$missing/challenge"
send GET "/scep/applications/$missing/profiles/$missing/pkiclient.exe?operation=GetCACaps"

est=/.well-known/est
send GET "$est/$missing/cacerts"
send POST "$est/$missing/simpleenroll" application/pkcs10 AAAA
send POST "$est/$missing/simplereenroll" application/pkcs10 AAAA
send GET "$est/applications/$missing/profiles/$missing/cacerts"
send POST "$est/applications/$missing/profiles/$missing/simpleenroll" application/pkcs10 AAAA

acme=/api/v1/cert-manager/acme/profiles/$missing
send GET "$acme/directory"
send HEAD "$acme/new-nonce"
send GET "$acme/new-nonce"
send POST "$acme/new-account" application/jose+json '{}'
send POST "$acme/new-order" application/jose+json '{"protected":"","payload":"","signature":""}'
send POST "$acme/orders/$missing/finalize" application/jose+json '{}'
send GET "/api/v1/cert-manager/acme/applications/$missing/profiles/$missing/directory"

send POST "/cep/applications/$missing/profiles/$missing" application/soap+xml '<x/>'
send POST "/ces/applications/$missing/profiles/$missing" application/soap+xml '<x/>'
