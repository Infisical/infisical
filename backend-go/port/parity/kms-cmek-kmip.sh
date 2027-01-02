#!/usr/bin/env bash
# Parity run for the kms-cmek-kmip unit: CMEK (/api/v1/kms), OIDC issuer (/api/v1/oidc-issuer),
# KMIP clients, KMIP servers and the KMIP spec routes (/api/v1/kmip).
#
#   kms-cmek-kmip.sh seed   talks to the TS backend only and writes $STATE. Run it once after
#                           port/shadowdiff/run.sh, then copy the TS database over the Go one
#                           (pg_dump shadow_ts_N | psql shadow_go_N) and restart the Go binary.
#   kms-cmek-kmip.sh run    sends every owned route through the shadowdiff proxy. Re-runnable:
#                           every resource name carries a per-run suffix.
#
# The seed step exists for two reasons. Go has no bootstrap, project or identity routes yet, so
# the admin, the KMS project and the no-access identity cannot be created through the proxy.
# And the spec routes authenticate a session by the serial number of the KMIP server certificate,
# which only appears inside a PEM the proxy cannot translate; a server that connected before the
# copy has the same certificate row on both sides.
set -euo pipefail

TS=${TS_URL:-http://127.0.0.1:4100}
PROXY=${PROXY_URL:-http://127.0.0.1:8080}
ROOT=$(git -C "$(dirname "$0")" rev-parse --show-toplevel)
STATE=${STATE:-$ROOT/.shadow/kms-cmek-kmip.env}
RUN=$(date +%s | tail -c 7)
BASE=$PROXY
BODY=""
STATUS=""

# call METHOD PATH [JSON_BODY] [TOKEN] [extra curl args...]
call() {
  local method=$1 path=$2 body=${3:-} token=${4-${TOKEN:-}}
  shift; shift; [ $# -gt 0 ] && shift; [ $# -gt 0 ] && shift
  local args=(-s -m 60 -X "$method" -w '\n%{http_code}' "$@")
  [ -n "$token" ] && args+=(-H "authorization: Bearer $token")
  [ -n "$body" ] && args+=(-H 'content-type: application/json' -d "$body")
  local out
  out=$(curl "${args[@]}" "$BASE$path")
  STATUS=${out##*$'\n'}
  BODY=${out%$'\n'*}
  printf '%-6s %-78s %s\n' "$method" "${path:0:78}" "$STATUS"
}
field() { printf '%s' "$BODY" | jq -r "$1"; }
b64() { printf '%s' "$1" | base64 -w0; }
serial() { printf '%s' "$1" | openssl x509 -noout -serial | cut -d= -f2 | tr 'A-F' 'a-f'; }

seed() {
  BASE=$TS
  call POST /api/v1/admin/bootstrap '{"email":"admin@example.com","password":"Sup3rSecret!pass","organization":"parity"}' ""
  TOKEN=$(field .identity.credentials.token)
  local org; org=$(field .organization.id)
  call POST /api/v1/projects '{"projectName":"kms-parity","type":"kms"}'
  local project; project=$(field .project.id)
  call POST /api/v1/identities "{\"name\":\"outsider\",\"organizationId\":\"$org\",\"role\":\"no-access\"}"
  local outsider; outsider=$(field .identity.id)
  call POST "/api/v1/auth/token-auth/identities/$outsider" '{}'
  call POST "/api/v1/auth/token-auth/identities/$outsider/tokens" '{}'
  local outsider_token; outsider_token=$(field .accessToken)
  seed_kmip "$org" "$project" "$outsider_token"
}

# seed_kmip ORG PROJECT OUTSIDER_TOKEN: a connected KMIP server and a client certificate.
# Keys whose material both backends must share: the proxy cannot translate a ciphertext, signature or
# MAC produced by one side into the other side's, so round trips only agree on a key copied with the database.
seed_keys() {
  BASE=$TS
  local project=$1 spec name
  for spec in AES: RSA:sign-verify:RSA_2048 EC:sign-verify:ECC_NIST_P256 ED:sign-verify:ED25519 \
    MAC:generate-verify-mac:HMAC_SHA_256 KEM:encapsulate-decapsulate:ML_KEM_768; do
    name=${spec%%:*}; spec=${spec#*:}
    if [ -z "$spec" ]; then
      call POST /api/v1/kms/keys "{\"projectId\":\"$project\",\"name\":\"seed-${name,,}\"}"
    else
      call POST /api/v1/kms/keys "{\"projectId\":\"$project\",\"name\":\"seed-${name,,}\",\"keyUsage\":\"${spec%%:*}\",\"algorithm\":\"${spec#*:}\"}"
    fi
    echo "SEED_$name=$(field .key.id)" >>"$STATE"
  done
}

seed_kmip() {
  BASE=$TS
  local org=$1 project=$2 outsider_token=$3
  call POST /api/v1/kmip/servers '{"name":"seed-server","hostnamesOrIps":"localhost,127.0.0.1","authMethod":{"method":"token"}}'
  local server; server=$(field .id)
  call POST "/api/v1/kmip/servers/$server/token-auth/generate-enrollment-token"
  call POST /api/v1/kmip/servers/login "{\"method\":\"token\",\"token\":\"$(field .token)\"}" ""
  local server_token; server_token=$(field .accessToken)
  call POST /api/v1/kmip/servers/connect '' "$server_token"
  local server_serial; server_serial=$(serial "$(field .certificate)")
  call POST /api/v1/kmip/clients "{\"projectId\":\"$project\",\"name\":\"seed-client\",\"permissions\":[\"create\",\"locate\",\"get\",\"get-attributes\",\"activate\",\"revoke\",\"destroy\",\"register\"]}"
  local client; client=$(field .id)
  call POST "/api/v1/kmip/clients/$client/certificates" '{"keyAlgorithm":"RSA_2048","ttl":"30d"}'
  local client_serial; client_serial=$(field .serialNumber)
  call POST /api/v1/kmip/clients "{\"projectId\":\"$project\",\"name\":\"seed-readonly\",\"permissions\":[\"locate\"]}"
  local ro_client; ro_client=$(field .id)
  call POST "/api/v1/kmip/clients/$ro_client/certificates" '{"keyAlgorithm":"EC_prime256v1","ttl":"30d"}'
  local ro_serial; ro_serial=$(field .serialNumber)
  mkdir -p "$(dirname "$STATE")"
  cat >"$STATE" <<EOF
TOKEN=$TOKEN
OUTSIDER_TOKEN=$outsider_token
ORG_ID=$org
PROJECT_ID=$project
SEED_SERVER_ID=$server
SERVER_TOKEN=$server_token
SERVER_SERIAL=$server_serial
CLIENT_ID=$client
CLIENT_SERIAL=$client_serial
RO_CLIENT_ID=$ro_client
RO_CLIENT_SERIAL=$ro_serial
EOF
  seed_keys "$project"
  echo "wrote $STATE; now copy the TS database over the Go one and restart Go"
}

cmek() {
  local p=$PROJECT_ID missing=00000000-0000-4000-8000-000000000000
  echo "--- cmek: symmetric"
  call POST /api/v1/kms/keys "{\"projectId\":\"$p\",\"name\":\"aes-$RUN\",\"description\":\"parity\"}"
  local aes; aes=$(field .key.id)
  call POST /api/v1/kms/keys "{\"projectId\":\"$p\",\"name\":\"aes-$RUN\"}"
  call POST /api/v1/kms/keys "{\"projectId\":\"$p\",\"name\":\"Not A Slug\"}"
  call POST /api/v1/kms/keys "{\"projectId\":\"$p\",\"name\":\"bad-$RUN\",\"keyUsage\":\"sign-verify\",\"algorithm\":\"aes-256-gcm\"}"
  call POST /api/v1/kms/keys "{\"projectId\":\"$p\",\"name\":\"bad-$RUN\",\"algorithm\":\"RSA_2048\"}"
  call POST /api/v1/kms/keys "{\"name\":\"bad-$RUN\"}"
  call POST /api/v1/kms/keys "{\"projectId\":\"$p\",\"name\":\"noauth-$RUN\"}" ""
  call POST /api/v1/kms/keys "{\"projectId\":\"$p\",\"name\":\"outsider-$RUN\"}" "$OUTSIDER_TOKEN"
  call POST /api/v1/kms/keys "{\"projectId\":\"$missing\",\"name\":\"ghost-$RUN\"}"
  call POST /api/v1/kms/keys "{\"projectId\":\"$p\",\"name\":\"aes128-$RUN\",\"encryptionAlgorithm\":\"aes-128-gcm\",\"isExportable\":false,\"hasDeleteProtection\":true}"
  local protected; protected=$(field .key.id)
  call GET "/api/v1/kms/keys/$aes"
  call GET "/api/v1/kms/keys/$aes" "" ""
  call GET "/api/v1/kms/keys/$aes" "" "$OUTSIDER_TOKEN"
  call GET "/api/v1/kms/keys/$missing"
  call GET /api/v1/kms/keys/not-a-uuid
  call GET "/api/v1/kms/keys/key-name/aes-$RUN?projectId=$p"
  call GET "/api/v1/kms/keys/key-name/aes-$RUN"
  call GET "/api/v1/kms/keys/key-name/nope-$RUN?projectId=$p"
  call GET "/api/v1/kms/keys/key-name/aes-$RUN?projectId=$p" "" "$OUTSIDER_TOKEN"
  call GET "/api/v1/kms/keys?projectId=$p&search=$RUN"
  call GET "/api/v1/kms/keys?projectId=$p&search=$RUN&limit=1&offset=1&orderDirection=desc"
  call GET "/api/v1/kms/keys?projectId=$p&limit=1000"
  call GET /api/v1/kms/keys
  call GET "/api/v1/kms/keys?projectId=$p" "" ""
  call GET "/api/v1/kms/keys?projectId=$p" "" "$OUTSIDER_TOKEN"
  call PATCH "/api/v1/kms/keys/$aes" "{\"name\":\"aes-renamed-$RUN\",\"description\":\"updated\"}"
  call PATCH "/api/v1/kms/keys/$aes" "{\"name\":\"aes128-$RUN\"}"
  call PATCH "/api/v1/kms/keys/$aes" '{"name":"Bad Name"}'
  call PATCH "/api/v1/kms/keys/$aes" '{"isPublicKeyPublished":true}'
  call PATCH "/api/v1/kms/keys/$missing" '{"description":"x"}'
  call PATCH "/api/v1/kms/keys/$aes" '{"description":"x"}' "$OUTSIDER_TOKEN"
  call GET "/api/v1/kms/keys/$aes"
  call POST "/api/v1/kms/keys/$aes/encrypt" "{\"plaintext\":\"$(b64 hello)\"}"
  call POST "/api/v1/kms/keys/$SEED_AES/encrypt" "{\"plaintext\":\"$(b64 hello)\"}"
  local ct; ct=$(field .ciphertext)
  call POST "/api/v1/kms/keys/$SEED_AES/decrypt" "{\"ciphertext\":\"$ct\"}"
  call POST "/api/v1/kms/keys/$aes/encrypt" '{"plaintext":"not base64!"}'
  call POST "/api/v1/kms/keys/$aes/encrypt" '{}'
  call POST "/api/v1/kms/keys/$aes/encrypt" "{\"plaintext\":\"$(b64 hello)\"}" "$OUTSIDER_TOKEN"
  call POST "/api/v1/kms/keys/$missing/encrypt" "{\"plaintext\":\"$(b64 hello)\"}"
  call POST "/api/v1/kms/keys/$aes/decrypt" "{\"ciphertext\":\"$(b64 garbage-garbage-garbage-garbage-garbage)\"}"
  call POST "/api/v1/kms/keys/$aes/decrypt" '{}'
  call POST "/api/v1/kms/keys/$aes/decrypt" "{\"ciphertext\":\"$ct\"}" ""
  call POST "/api/v1/kms/keys/$aes/sign" "{\"signingAlgorithm\":\"RSASSA_PSS_SHA_256\",\"data\":\"$(b64 hello)\"}"
  call POST "/api/v1/kms/keys/$aes/generate-mac" "{\"data\":\"$(b64 hello)\"}"
  call GET "/api/v1/kms/keys/$aes/public-key"
  call GET "/api/v1/kms/keys/$aes/signing-algorithms"
  call POST "/api/v1/kms/keys/$aes/rotate"
  call POST "/api/v1/kms/keys/$aes/decrypt" "{\"ciphertext\":\"$ct\"}"
  call GET "/api/v1/kms/keys/$aes"
  call POST "/api/v1/kms/keys/$missing/rotate"
  call POST "/api/v1/kms/keys/$aes/rotate" "" "$OUTSIDER_TOKEN"
  call GET "/api/v1/kms/keys/$aes/private-key"
  call GET "/api/v1/kms/keys/$protected/private-key"
  call GET "/api/v1/kms/keys/$aes/private-key" "" "$OUTSIDER_TOKEN"
  call PATCH "/api/v1/kms/keys/$aes" '{"isDisabled":true}'
  call POST "/api/v1/kms/keys/$aes/encrypt" "{\"plaintext\":\"$(b64 hello)\"}"
  call PATCH "/api/v1/kms/keys/$aes" '{"isDisabled":false}'

  echo "--- cmek: sign/verify"
  call POST /api/v1/kms/keys "{\"projectId\":\"$p\",\"name\":\"rsa-$RUN\",\"keyUsage\":\"sign-verify\",\"algorithm\":\"RSA_2048\",\"isPublicKeyPublished\":true}"
  local rsa; rsa=$(field .key.id)
  call POST /api/v1/kms/keys "{\"projectId\":\"$p\",\"name\":\"ec-$RUN\",\"keyUsage\":\"sign-verify\",\"algorithm\":\"ECC_NIST_P256\"}"
  local ec; ec=$(field .key.id)
  call POST /api/v1/kms/keys "{\"projectId\":\"$p\",\"name\":\"ed-$RUN\",\"keyUsage\":\"sign-verify\",\"algorithm\":\"ED25519\"}"
  local ed; ed=$(field .key.id)
  call POST /api/v1/kms/keys "{\"projectId\":\"$p\",\"name\":\"mldsa-$RUN\",\"keyUsage\":\"sign-verify\",\"algorithm\":\"ML_DSA_65\"}"
  local mldsa; mldsa=$(field .key.id)
  local key
  for key in "$SEED_RSA" "$SEED_EC" "$SEED_ED" "$mldsa"; do
    call GET "/api/v1/kms/keys/$key/signing-algorithms"
    local alg; alg=$(field '.signingAlgorithms[0]')
    call GET "/api/v1/kms/keys/$key/public-key"
    call POST "/api/v1/kms/keys/$key/sign" "{\"signingAlgorithm\":\"$alg\",\"data\":\"$(b64 hello)\"}"
    local sig; sig=$(field .signature)
    call POST "/api/v1/kms/keys/$key/verify" "{\"signingAlgorithm\":\"$alg\",\"data\":\"$(b64 hello)\",\"signature\":\"$sig\"}"
    call POST "/api/v1/kms/keys/$key/verify" "{\"signingAlgorithm\":\"$alg\",\"data\":\"$(b64 other)\",\"signature\":\"$sig\"}"
    call GET "/api/v1/kms/keys/$key/jwks.json" "" ""
    call GET "/api/v1/kms/keys/$key/private-key"
  done
  call POST "/api/v1/kms/keys/$rsa/sign" "{\"signingAlgorithm\":\"ECDSA_SHA_256\",\"data\":\"$(b64 hello)\"}"
  call POST "/api/v1/kms/keys/$rsa/sign" "{\"signingAlgorithm\":\"nope\",\"data\":\"$(b64 hello)\"}"
  call POST "/api/v1/kms/keys/$rsa/sign" "{\"signingAlgorithm\":\"RSASSA_PSS_SHA_256\",\"isDigest\":true,\"data\":\"$(b64 short)\"}"
  call POST "/api/v1/kms/keys/$rsa/sign" "{\"signingAlgorithm\":\"RSASSA_PSS_SHA_256\",\"isDigest\":true,\"data\":\"$(printf hello | openssl dgst -sha256 -binary | base64 -w0)\"}"
  call POST "/api/v1/kms/keys/$rsa/sign" "{\"signingAlgorithm\":\"RSASSA_PSS_SHA_256\",\"data\":\"$(b64 hello)\"}" "$OUTSIDER_TOKEN"
  call POST "/api/v1/kms/keys/$rsa/sign" "{\"signingAlgorithm\":\"RSASSA_PSS_SHA_256\",\"data\":\"$(b64 hello)\"}" ""
  call POST "/api/v1/kms/keys/$rsa/verify" "{\"signingAlgorithm\":\"RSASSA_PSS_SHA_256\",\"data\":\"$(b64 hello)\",\"signature\":\"!!\"}"
  call POST "/api/v1/kms/keys/$rsa/verify" "{\"signingAlgorithm\":\"RSASSA_PSS_SHA_256\",\"data\":\"$(b64 hello)\",\"signature\":\"$(b64 nope)\"}" "$OUTSIDER_TOKEN"
  call POST "/api/v1/kms/keys/$missing/sign" "{\"signingAlgorithm\":\"RSASSA_PSS_SHA_256\",\"data\":\"$(b64 hello)\"}"
  call POST "/api/v1/kms/keys/$rsa/encrypt" "{\"plaintext\":\"$(b64 hello)\"}"
  call POST "/api/v1/kms/keys/$rsa/rotate"
  call GET "/api/v1/kms/keys/$missing/public-key"
  call GET "/api/v1/kms/keys/$rsa/public-key" "" "$OUTSIDER_TOKEN"
  call GET "/api/v1/kms/keys/$rsa/public-key" "" ""
  call GET "/api/v1/kms/keys/$rsa/signing-algorithms" "" "$OUTSIDER_TOKEN"
  call GET "/api/v1/kms/keys/$missing/signing-algorithms"
  call GET "/api/v1/kms/keys/$missing/jwks.json" "" ""
  call GET /api/v1/kms/keys/not-a-uuid/jwks.json "" ""
  call PATCH "/api/v1/kms/keys/$ec" '{"isPublicKeyPublished":true}'
  call GET "/api/v1/kms/keys/$ec/jwks.json" "" ""
  call PATCH "/api/v1/kms/keys/$ec" '{"isDisabled":true}'
  call GET "/api/v1/kms/keys/$ec/jwks.json" "" ""

  echo "--- cmek: mac"
  call POST /api/v1/kms/keys "{\"projectId\":\"$p\",\"name\":\"mac-$RUN\",\"keyUsage\":\"generate-verify-mac\",\"algorithm\":\"HMAC_SHA_256\"}"
  local mac; mac=$(field .key.id)
  call POST "/api/v1/kms/keys/$SEED_MAC/generate-mac" "{\"data\":\"$(b64 hello)\"}"
  local tag; tag=$(field .mac)
  call POST "/api/v1/kms/keys/$SEED_MAC/verify-mac" "{\"data\":\"$(b64 hello)\",\"mac\":\"$tag\"}"
  call POST "/api/v1/kms/keys/$SEED_MAC/verify-mac" "{\"data\":\"$(b64 other)\",\"mac\":\"$tag\"}"
  call POST "/api/v1/kms/keys/$mac/verify-mac" "{\"data\":\"$(b64 hello)\",\"mac\":\"!!\"}"
  call POST "/api/v1/kms/keys/$mac/verify-mac" "{\"data\":\"$(b64 hello)\"}"
  call POST "/api/v1/kms/keys/$mac/generate-mac" '{}'
  call POST "/api/v1/kms/keys/$mac/generate-mac" "{\"data\":\"$(b64 hello)\"}" "$OUTSIDER_TOKEN"
  call POST "/api/v1/kms/keys/$mac/verify-mac" "{\"data\":\"$(b64 hello)\",\"mac\":\"$tag\"}" "$OUTSIDER_TOKEN"
  call POST "/api/v1/kms/keys/$mac/generate-mac" "{\"data\":\"$(b64 hello)\"}" ""
  call POST "/api/v1/kms/keys/$missing/generate-mac" "{\"data\":\"$(b64 hello)\"}"
  call POST "/api/v1/kms/keys/$missing/verify-mac" "{\"data\":\"$(b64 hello)\",\"mac\":\"$tag\"}"
  call POST "/api/v1/kms/keys/$mac/encrypt" "{\"plaintext\":\"$(b64 hello)\"}"
  call POST /api/v1/kms/keys "{\"projectId\":\"$p\",\"name\":\"badmac-$RUN\",\"keyUsage\":\"generate-verify-mac\",\"algorithm\":\"RSA_2048\"}"

  echo "--- cmek: kem"
  call POST /api/v1/kms/keys "{\"projectId\":\"$p\",\"name\":\"kem-$RUN\",\"keyUsage\":\"encapsulate-decapsulate\",\"algorithm\":\"ML_KEM_768\"}"
  local kem; kem=$(field .key.id)
  call GET "/api/v1/kms/keys/$kem/public-key"
  call POST "/api/v1/kms/keys/$SEED_KEM/encapsulate"
  local kem_ct; kem_ct=$(field .ciphertext)
  call POST "/api/v1/kms/keys/$SEED_KEM/decapsulate" "{\"ciphertext\":\"$kem_ct\"}"
  call POST "/api/v1/kms/keys/$kem/decapsulate" "{\"ciphertext\":\"$(b64 short)\"}"
  call POST "/api/v1/kms/keys/$kem/decapsulate" '{}'
  call POST "/api/v1/kms/keys/$SEED_KEM/wrap-key" "{\"plaintext\":\"$(b64 0123456789abcdef0123456789abcdef)\"}"
  local wrapped; wrapped=$(field .wrappedKey)
  call POST "/api/v1/kms/keys/$SEED_KEM/unwrap-key" "{\"wrappedKey\":\"$wrapped\"}"
  call POST "/api/v1/kms/keys/$kem/unwrap-key" "{\"wrappedKey\":\"$(b64 short)\"}"
  call POST "/api/v1/kms/keys/$kem/wrap-key" '{}'
  call POST "/api/v1/kms/keys/$kem/unwrap-key" '{}'
  for op in encapsulate decapsulate wrap-key unwrap-key; do
    call POST "/api/v1/kms/keys/$kem/$op" "{\"ciphertext\":\"$kem_ct\",\"plaintext\":\"$(b64 0123456789abcdef)\",\"wrappedKey\":\"$wrapped\"}" "$OUTSIDER_TOKEN"
    call POST "/api/v1/kms/keys/$kem/$op" "{\"ciphertext\":\"$kem_ct\",\"plaintext\":\"$(b64 0123456789abcdef)\",\"wrappedKey\":\"$wrapped\"}" ""
    call POST "/api/v1/kms/keys/$missing/$op" "{\"ciphertext\":\"$kem_ct\",\"plaintext\":\"$(b64 0123456789abcdef)\",\"wrappedKey\":\"$wrapped\"}"
    call POST "/api/v1/kms/keys/$aes/$op" "{\"ciphertext\":\"$kem_ct\",\"plaintext\":\"$(b64 0123456789abcdef)\",\"wrappedKey\":\"$wrapped\"}"
  done

  echo "--- cmek: bulk import/export"
  local material; material=$(openssl rand -base64 32)
  call POST /api/v1/kms/keys/bulk-import "{\"projectId\":\"$p\",\"keys\":[{\"name\":\"imp-$RUN\",\"keyUsage\":\"encrypt-decrypt\",\"algorithm\":\"aes-256-gcm\",\"keyMaterial\":\"$material\"}]}"
  local imported; imported=$(field '.keys[0].id')
  call POST /api/v1/kms/keys/bulk-import "{\"projectId\":\"$p\",\"keys\":[{\"name\":\"imp-$RUN\",\"keyUsage\":\"encrypt-decrypt\",\"algorithm\":\"aes-256-gcm\",\"keyMaterial\":\"$material\"}]}"
  call POST /api/v1/kms/keys/bulk-import "{\"projectId\":\"$p\",\"keys\":[{\"name\":\"imp2-$RUN\",\"keyUsage\":\"encrypt-decrypt\",\"algorithm\":\"aes-256-gcm\",\"keyMaterial\":\"$(b64 short)\"}]}"
  call POST /api/v1/kms/keys/bulk-import "{\"projectId\":\"$p\",\"keys\":[{\"name\":\"imp3-$RUN\",\"keyUsage\":\"sign-verify\",\"algorithm\":\"aes-256-gcm\",\"keyMaterial\":\"$material\"}]}"
  call POST /api/v1/kms/keys/bulk-import "{\"projectId\":\"$p\",\"keys\":[]}"
  call POST /api/v1/kms/keys/bulk-import "{\"projectId\":\"$p\",\"keys\":[{\"name\":\"imp4-$RUN\",\"keyUsage\":\"encrypt-decrypt\",\"algorithm\":\"aes-256-gcm\",\"keyMaterial\":\"$material\"}]}" "$OUTSIDER_TOKEN"
  call POST /api/v1/kms/keys/bulk-import "{\"projectId\":\"$p\",\"keys\":[{\"name\":\"imp4-$RUN\",\"keyUsage\":\"encrypt-decrypt\",\"algorithm\":\"aes-256-gcm\",\"keyMaterial\":\"$material\"}]}" ""
  call GET "/api/v1/kms/keys/$imported/private-key"
  call POST /api/v1/kms/keys/bulk-export-private-keys "{\"keyIds\":[\"$imported\",\"$rsa\"]}"
  call POST /api/v1/kms/keys/bulk-export-private-keys "{\"keyIds\":[\"$imported\",\"$protected\"]}"
  call POST /api/v1/kms/keys/bulk-export-private-keys "{\"keyIds\":[\"$missing\"]}"
  call POST /api/v1/kms/keys/bulk-export-private-keys '{"keyIds":[]}'
  call POST /api/v1/kms/keys/bulk-export-private-keys "{\"keyIds\":[\"$imported\"]}" "$OUTSIDER_TOKEN"
  call POST /api/v1/kms/keys/bulk-export-private-keys "{\"keyIds\":[\"$imported\"]}" ""

  echo "--- cmek: delete"
  call DELETE "/api/v1/kms/keys/$protected"
  call PATCH "/api/v1/kms/keys/$protected" '{"hasDeleteProtection":false}'
  call DELETE "/api/v1/kms/keys/$protected" "" "$OUTSIDER_TOKEN"
  call DELETE "/api/v1/kms/keys/$protected" "" ""
  call DELETE "/api/v1/kms/keys/$protected"
  call DELETE "/api/v1/kms/keys/$protected"
  call GET "/api/v1/kms/keys/$protected"
  call DELETE /api/v1/kms/keys/not-a-uuid
  for key in "$aes" "$rsa" "$ec" "$ed" "$mldsa" "$mac" "$kem" "$imported"; do call DELETE "/api/v1/kms/keys/$key"; done
  call GET "/api/v1/kms/keys?projectId=$p&search=$RUN"
}

oidc_issuer() {
  echo "--- oidc issuer"
  local missing=00000000-0000-4000-8000-000000000000
  call GET "/api/v1/oidc-issuer/organizations/$ORG_ID/.well-known/openid-configuration" "" ""
  call GET "/api/v1/oidc-issuer/organizations/$ORG_ID/.well-known/jwks.json" "" ""
  call GET "/api/v1/oidc-issuer/organizations/$ORG_ID/.well-known/jwks.json" "" ""
  call GET "/api/v1/oidc-issuer/organizations/$missing/.well-known/openid-configuration" "" ""
  call GET "/api/v1/oidc-issuer/organizations/$missing/.well-known/jwks.json" "" ""
  call GET /api/v1/oidc-issuer/organizations/not-a-uuid/.well-known/openid-configuration "" ""
  call GET /api/v1/oidc-issuer/organizations/not-a-uuid/.well-known/jwks.json "" ""
}

kmip_clients() {
  echo "--- kmip clients"
  local p=$PROJECT_ID missing=00000000-0000-4000-8000-000000000000
  call POST /api/v1/kmip/clients "{\"projectId\":\"$p\",\"name\":\"client-$RUN\",\"description\":\"parity\",\"permissions\":[\"create\",\"get\"]}"
  local client; client=$(field .id)
  call POST /api/v1/kmip/clients "{\"projectId\":\"$p\",\"name\":\"client-$RUN\",\"permissions\":[]}"
  call POST /api/v1/kmip/clients "{\"projectId\":\"$p\",\"name\":\" \",\"permissions\":[]}"
  call POST /api/v1/kmip/clients "{\"projectId\":\"$p\",\"name\":\"bad-$RUN\",\"permissions\":[\"nope\"]}"
  call POST /api/v1/kmip/clients "{\"projectId\":\"$p\",\"name\":\"bad-$RUN\"}"
  call POST /api/v1/kmip/clients "{\"projectId\":\"$missing\",\"name\":\"bad-$RUN\",\"permissions\":[]}"
  call POST /api/v1/kmip/clients "{\"projectId\":\"$p\",\"name\":\"bad-$RUN\",\"permissions\":[]}" "$OUTSIDER_TOKEN"
  call POST /api/v1/kmip/clients "{\"projectId\":\"$p\",\"name\":\"bad-$RUN\",\"permissions\":[]}" ""
  call GET "/api/v1/kmip/clients/$client"
  call GET "/api/v1/kmip/clients/$client" "" "$OUTSIDER_TOKEN"
  call GET "/api/v1/kmip/clients/$client" "" ""
  call GET "/api/v1/kmip/clients/$missing"
  call GET /api/v1/kmip/clients/not-a-uuid
  call GET "/api/v1/kmip/clients?projectId=$p&search=$RUN"
  call GET "/api/v1/kmip/clients?projectId=$p&limit=1&offset=1&orderDirection=desc"
  call GET "/api/v1/kmip/clients?projectId=$p&limit=0"
  call GET "/api/v1/kmip/clients?projectId=$p&orderBy=nope"
  call GET /api/v1/kmip/clients
  call GET "/api/v1/kmip/clients?projectId=$p" "" "$OUTSIDER_TOKEN"
  call GET "/api/v1/kmip/clients?projectId=$p" "" ""
  call PATCH "/api/v1/kmip/clients/$client" "{\"name\":\"client-renamed-$RUN\",\"description\":\"updated\",\"permissions\":[\"locate\",\"register\"]}"
  call PATCH "/api/v1/kmip/clients/$client" '{"name":"x"}'
  call PATCH "/api/v1/kmip/clients/$client" '{"name":"x","permissions":["nope"]}'
  call PATCH "/api/v1/kmip/clients/$missing" '{"name":"x","permissions":[]}'
  call PATCH "/api/v1/kmip/clients/$client" '{"name":"x","permissions":[]}' "$OUTSIDER_TOKEN"
  call PATCH "/api/v1/kmip/clients/$client" '{"name":"x","permissions":[]}' ""
  call GET "/api/v1/kmip/clients/$client"
  local algorithm
  for algorithm in RSA_2048 EC_prime256v1 EC_secp384r1; do
    call POST "/api/v1/kmip/clients/$client/certificates" "{\"keyAlgorithm\":\"$algorithm\",\"ttl\":\"2h\"}"
  done
  local csr; csr=$(openssl req -new -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -keyout /dev/null -subj "/CN=parity" 2>/dev/null | jq -Rs .)
  call POST "/api/v1/kmip/clients/$client/certificates" "{\"ttl\":\"2h\",\"csr\":$csr}"
  call POST "/api/v1/kmip/clients/$client/certificates" '{"ttl":"2h","csr":"not a csr"}'
  call POST "/api/v1/kmip/clients/$client/certificates" '{"ttl":"2h"}'
  call POST "/api/v1/kmip/clients/$client/certificates" '{"keyAlgorithm":"RSA_2048","ttl":"10m"}'
  call POST "/api/v1/kmip/clients/$client/certificates" '{"keyAlgorithm":"RSA_2048","ttl":"forever"}'
  call POST "/api/v1/kmip/clients/$client/certificates" '{"keyAlgorithm":"DSA","ttl":"2h"}'
  call POST "/api/v1/kmip/clients/$client/certificates" '{"keyAlgorithm":"ML-DSA-65","ttl":"2h"}'
  call POST "/api/v1/kmip/clients/$missing/certificates" '{"keyAlgorithm":"RSA_2048","ttl":"2h"}'
  call POST "/api/v1/kmip/clients/$client/certificates" '{"keyAlgorithm":"RSA_2048","ttl":"2h"}' "$OUTSIDER_TOKEN"
  call POST "/api/v1/kmip/clients/$client/certificates" '{"keyAlgorithm":"RSA_2048","ttl":"2h"}' ""
  call POST /api/v1/kmip/server-registration '{"hostnamesOrIps":"localhost,10.0.0.1","commonName":"legacy","ttl":"30d"}'
  call POST /api/v1/kmip/server-registration '{"hostnamesOrIps":"localhost","keyAlgorithm":"EC_prime256v1","ttl":"30d"}'
  call POST /api/v1/kmip/server-registration '{"hostnamesOrIps":"bad host!","ttl":"30d"}'
  call POST /api/v1/kmip/server-registration '{"hostnamesOrIps":"localhost","ttl":"nope"}'
  call POST /api/v1/kmip/server-registration '{"ttl":"30d"}'
  call POST /api/v1/kmip/server-registration '{"hostnamesOrIps":"localhost","ttl":"30d"}' "$OUTSIDER_TOKEN"
  call POST /api/v1/kmip/server-registration '{"hostnamesOrIps":"localhost","ttl":"30d"}' ""
  call DELETE "/api/v1/kmip/clients/$client" "" "$OUTSIDER_TOKEN"
  call DELETE "/api/v1/kmip/clients/$client" "" ""
  call DELETE "/api/v1/kmip/clients/$client"
  call DELETE "/api/v1/kmip/clients/$client"
  call GET "/api/v1/kmip/clients/$client"
  call DELETE /api/v1/kmip/clients/not-a-uuid
}

kmip_servers() {
  echo "--- kmip servers"
  local missing=00000000-0000-4000-8000-000000000000
  # The list has no ORDER BY on either side and the proxy pairs ids by position, so it is only
  # compared while the seeded server is the single row.
  call GET /api/v1/kmip/servers
  call GET /api/v1/kmip/servers "" "$OUTSIDER_TOKEN"
  call GET /api/v1/kmip/servers "" ""
  call POST /api/v1/kmip/servers "{\"name\":\"srv-$RUN\",\"hostnamesOrIps\":\"kmip.example.com, 10.0.0.5\",\"authMethod\":{\"method\":\"token\"}}"
  local server; server=$(field .id)
  call POST /api/v1/kmip/servers "{\"name\":\"srv-$RUN\",\"hostnamesOrIps\":\"localhost\",\"authMethod\":{\"method\":\"token\"}}"
  call POST /api/v1/kmip/servers "{\"name\":\"Bad Name\",\"hostnamesOrIps\":\"localhost\",\"authMethod\":{\"method\":\"token\"}}"
  call POST /api/v1/kmip/servers "{\"name\":\"\",\"hostnamesOrIps\":\"localhost\",\"authMethod\":{\"method\":\"token\"}}"
  call POST /api/v1/kmip/servers "{\"name\":\"this-name-is-much-longer-than-thirty-two-chars\",\"hostnamesOrIps\":\"localhost\",\"authMethod\":{\"method\":\"token\"}}"
  call POST /api/v1/kmip/servers "{\"name\":\"bad-$RUN\",\"hostnamesOrIps\":\"bad host!\",\"authMethod\":{\"method\":\"token\"}}"
  call POST /api/v1/kmip/servers "{\"name\":\"bad-$RUN\",\"hostnamesOrIps\":\"localhost\",\"ttl\":\"10m\",\"authMethod\":{\"method\":\"token\"}}"
  call POST /api/v1/kmip/servers "{\"name\":\"bad-$RUN\",\"hostnamesOrIps\":\"localhost\",\"keyAlgorithm\":\"DSA\",\"authMethod\":{\"method\":\"token\"}}"
  call POST /api/v1/kmip/servers "{\"name\":\"bad-$RUN\",\"hostnamesOrIps\":\"localhost\"}"
  call POST /api/v1/kmip/servers "{\"name\":\"bad-$RUN\",\"hostnamesOrIps\":\"localhost\",\"authMethod\":{\"method\":\"nope\"}}"
  call POST /api/v1/kmip/servers "{\"name\":\"bad-$RUN\",\"hostnamesOrIps\":\"localhost\",\"authMethod\":{\"method\":\"aws\"}}"
  call POST /api/v1/kmip/servers "{\"name\":\"bad-$RUN\",\"hostnamesOrIps\":\"localhost\",\"authMethod\":{\"method\":\"aws\",\"stsEndpoint\":\"https://sts.amazonaws.com/\",\"allowedPrincipalArns\":\"\",\"allowedAccountIds\":\"\"}}"
  call POST /api/v1/kmip/servers "{\"name\":\"bad-$RUN\",\"hostnamesOrIps\":\"localhost\",\"authMethod\":{\"method\":\"token\"}}" "$OUTSIDER_TOKEN"
  call POST /api/v1/kmip/servers "{\"name\":\"bad-$RUN\",\"hostnamesOrIps\":\"localhost\",\"authMethod\":{\"method\":\"token\"}}" ""
  call POST /api/v1/kmip/servers "{\"name\":\"aws-$RUN\",\"hostnamesOrIps\":\"localhost\",\"ttl\":\"30d\",\"keyAlgorithm\":\"EC_prime256v1\",\"authMethod\":{\"method\":\"aws\",\"stsEndpoint\":\"https://sts.amazonaws.com/\",\"allowedPrincipalArns\":\"arn:aws:iam::123456789012:role/kmip\",\"allowedAccountIds\":\"123456789012\"}}"
  local aws_server; aws_server=$(field .id)
  call GET "/api/v1/kmip/servers/$server"
  call GET "/api/v1/kmip/servers/$aws_server"
  call GET "/api/v1/kmip/servers/$server" "" "$OUTSIDER_TOKEN"
  call GET "/api/v1/kmip/servers/$server" "" ""
  call GET "/api/v1/kmip/servers/$missing"
  call GET /api/v1/kmip/servers/not-a-uuid
  call PATCH "/api/v1/kmip/servers/$server" '{"hostnamesOrIps":"kmip2.example.com","ttl":"90d","keyAlgorithm":"EC_secp384r1"}'
  call PATCH "/api/v1/kmip/servers/$server" '{"ttl":null}'
  call PATCH "/api/v1/kmip/servers/$server" '{"ttl":"5m"}'
  call PATCH "/api/v1/kmip/servers/$server" '{"hostnamesOrIps":"bad host!"}'
  call PATCH "/api/v1/kmip/servers/$server" '{"keyAlgorithm":"DSA"}'
  call PATCH "/api/v1/kmip/servers/$server" '{"authMethod":{"method":"aws","stsEndpoint":"https://sts.amazonaws.com/","allowedPrincipalArns":"","allowedAccountIds":""}}'
  call PATCH "/api/v1/kmip/servers/$aws_server" '{"authMethod":{"method":"aws","stsEndpoint":"https://sts.amazonaws.com/","allowedPrincipalArns":"","allowedAccountIds":"210987654321"}}'
  call PATCH "/api/v1/kmip/servers/$missing" '{"ttl":"90d"}'
  call PATCH "/api/v1/kmip/servers/$server" '{"ttl":"90d"}' "$OUTSIDER_TOKEN"
  call PATCH "/api/v1/kmip/servers/$server" '{"ttl":"90d"}' ""
  call GET "/api/v1/kmip/servers/$server"
  call GET "/api/v1/kmip/servers/$aws_server"

  call POST "/api/v1/kmip/servers/$server/token-auth/generate-enrollment-token"
  local enrollment; enrollment=$(field .token)
  call POST "/api/v1/kmip/servers/$aws_server/token-auth/generate-enrollment-token"
  call POST "/api/v1/kmip/servers/$missing/token-auth/generate-enrollment-token"
  call POST "/api/v1/kmip/servers/$server/token-auth/generate-enrollment-token" "" "$OUTSIDER_TOKEN"
  call POST "/api/v1/kmip/servers/$server/token-auth/generate-enrollment-token" "" ""
  call POST /api/v1/kmip/servers/login '{"method":"token","token":"not-a-real-token"}' ""
  call POST /api/v1/kmip/servers/login '{"method":"token"}' ""
  call POST /api/v1/kmip/servers/login '{"method":"nope"}' ""
  call POST /api/v1/kmip/servers/login "{\"method\":\"aws\",\"kmipServerId\":\"$aws_server\"}" ""
  call POST /api/v1/kmip/servers/login "{\"method\":\"aws\",\"kmipServerId\":\"$aws_server\",\"iamHttpRequestMethod\":\"GET\",\"iamRequestBody\":\"$(b64 x)\",\"iamRequestHeaders\":\"$(b64 '{}')\"}" ""
  call POST /api/v1/kmip/servers/login "{\"method\":\"aws\",\"kmipServerId\":\"$server\",\"iamHttpRequestMethod\":\"POST\",\"iamRequestBody\":\"$(b64 'Action=GetCallerIdentity&Version=2011-06-15')\",\"iamRequestHeaders\":\"$(b64 '{}')\"}" ""
  call POST /api/v1/kmip/servers/login "{\"method\":\"token\",\"token\":\"$enrollment\"}" ""
  local server_token; server_token=$(field .accessToken)
  call POST /api/v1/kmip/servers/login "{\"method\":\"token\",\"token\":\"$enrollment\"}" ""
  call GET "/api/v1/kmip/servers/$server"
  call POST /api/v1/kmip/servers/connect "" "$server_token"
  call POST /api/v1/kmip/servers/connect "" ""
  call POST /api/v1/kmip/servers/connect ""
  call GET /api/v1/kmip/servers "" "$server_token"
  call POST "/api/v1/kmip/servers/$server/revoke"
  call POST /api/v1/kmip/servers/connect "" "$server_token"
  call POST "/api/v1/kmip/servers/$missing/revoke"
  call POST "/api/v1/kmip/servers/$server/revoke" "" "$OUTSIDER_TOKEN"
  call POST "/api/v1/kmip/servers/$server/revoke" "" ""
  call GET "/api/v1/kmip/servers/$server"
  call DELETE "/api/v1/kmip/servers/$server" "" "$OUTSIDER_TOKEN"
  call DELETE "/api/v1/kmip/servers/$server" "" ""
  call DELETE "/api/v1/kmip/servers/$server"
  call DELETE "/api/v1/kmip/servers/$server"
  call DELETE "/api/v1/kmip/servers/$aws_server"
  call DELETE /api/v1/kmip/servers/not-a-uuid
  call GET /api/v1/kmip/servers
}

# spec OP BODY [CLIENT_ID CLIENT_SERIAL [SERVER_SERIAL [TOKEN [PROJECT]]]]
spec() {
  local op=$1 body=$2 client=${3-$CLIENT_ID} client_serial=${4-$CLIENT_SERIAL} server_serial=${5-$SERVER_SERIAL} token=${6-$SERVER_TOKEN} project=${7-$PROJECT_ID}
  local headers=()
  [ -n "$client" ] && headers+=(-H "x-kmip-client-id: $client")
  [ -n "$project" ] && headers+=(-H "x-kmip-project-id: $project")
  [ -n "$client_serial" ] && headers+=(-H "x-kmip-client-certificate-serial-number: $client_serial")
  [ -n "$server_serial" ] && headers+=(-H "x-kmip-server-certificate-serial-number: $server_serial")
  call POST "/api/v1/kmip/spec/$op" "$body" "$token" "${headers[@]}"
}

kmip_spec() {
  echo "--- kmip spec"
  local missing=00000000-0000-4000-8000-000000000000
  spec create '{"algorithm":"aes-256-gcm"}'
  local key; key=$(field .id)
  spec create '{"algorithm":"aes-128-gcm"}'
  local key128; key128=$(field .id)
  spec create '{"algorithm":"RSA_2048"}'
  spec create '{}'
  spec get "{\"id\":\"$key\"}"
  spec get-attributes "{\"id\":\"$key\"}"
  spec locate '{}'
  spec destroy "{\"id\":\"$key\"}"
  spec activate "{\"id\":\"$key\"}"
  spec revoke "{\"id\":\"$key\"}"
  spec get-attributes "{\"id\":\"$key\"}"
  spec activate "{\"id\":\"$key\"}"
  spec get "{\"id\":\"$key\"}"
  spec destroy "{\"id\":\"$key\"}"
  spec get "{\"id\":\"$key\"}"
  spec register "{\"key\":\"$(openssl rand -base64 32)\",\"name\":\"reg-$RUN\",\"algorithm\":\"aes-256-gcm\",\"kmipMetadata\":{\"cryptographicUsageMask\":12,\"label\":\"parity\"}}"
  local registered; registered=$(field .id)
  spec register "{\"key\":\"$(openssl rand -base64 32)\",\"name\":\"reg-$RUN\",\"algorithm\":\"aes-256-gcm\"}"
  spec register "{\"key\":\"$(openssl rand -base64 8)\",\"name\":\"reg-short-$RUN\",\"algorithm\":\"aes-256-gcm\"}"
  spec register "{\"name\":\"reg-bad-$RUN\",\"algorithm\":\"aes-256-gcm\"}"
  spec get "{\"id\":\"$registered\"}"
  spec get-attributes "{\"id\":\"$registered\"}"
  spec locate '{}'
  local op
  for op in get get-attributes destroy activate revoke; do
    spec "$op" "{\"id\":\"$missing\"}"
    spec "$op" '{"id":"not-a-uuid"}'
    spec "$op" "{\"id\":\"$key128\"}" "$RO_CLIENT_ID" "$RO_CLIENT_SERIAL"
  done
  spec create '{"algorithm":"aes-256-gcm"}' "$RO_CLIENT_ID" "$RO_CLIENT_SERIAL"
  spec register "{\"key\":\"$(openssl rand -base64 32)\",\"name\":\"ro-$RUN\",\"algorithm\":\"aes-256-gcm\"}" "$RO_CLIENT_ID" "$RO_CLIENT_SERIAL"
  spec locate '{}' "$RO_CLIENT_ID" "$RO_CLIENT_SERIAL"
  spec locate '{}' "$CLIENT_ID" "$RO_CLIENT_SERIAL"
  spec locate '{}' "$CLIENT_ID" "00ff"
  spec locate '{}' "$CLIENT_ID" "$CLIENT_SERIAL" "00ff"
  spec locate '{}' "$CLIENT_ID" "$CLIENT_SERIAL" ""
  spec locate '{}' "$CLIENT_ID" ""
  spec locate '{}' "" "$CLIENT_SERIAL"
  spec locate '{}' "$CLIENT_ID" "$CLIENT_SERIAL" "$SERVER_SERIAL" "$SERVER_TOKEN" ""
  spec locate '{}' "$missing"
  spec locate '{}' not-a-uuid
  spec locate '{}' "$CLIENT_ID" "$CLIENT_SERIAL" "$SERVER_SERIAL" "$SERVER_TOKEN" "$missing"
  spec locate '{}' "$CLIENT_ID" "$CLIENT_SERIAL" "$SERVER_SERIAL" "$TOKEN"
  spec locate '{}' "$CLIENT_ID" "$CLIENT_SERIAL" "$SERVER_SERIAL" ""
  spec revoke "{\"id\":\"$key128\"}"
  spec destroy "{\"id\":\"$key128\"}"
  spec revoke "{\"id\":\"$registered\"}"
  spec destroy "{\"id\":\"$registered\"}"
  spec locate '{}'
}

case ${1:-run} in
seed)
  seed
  ;;
seed-keys)
  # shellcheck disable=SC1090
  . "$STATE"
  seed_keys "$PROJECT_ID"
  ;;
seed-kmip)
  # shellcheck disable=SC1090
  . "$STATE"
  seed_kmip "$ORG_ID" "$PROJECT_ID" "$OUTSIDER_TOKEN"
  ;;
run)
  # shellcheck disable=SC1090
  . "$STATE"
  cmek
  oidc_issuer
  kmip_clients
  kmip_servers
  kmip_spec
  echo "done; see $ROOT/.shadow/diffs.jsonl and $PROXY/__shadow/summary"
  ;;
*)
  echo "usage: $0 seed|seed-kmip|seed-keys|run" >&2
  exit 2
  ;;
esac
