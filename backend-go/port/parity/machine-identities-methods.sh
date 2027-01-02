#!/usr/bin/env bash
# Parity run for the machine-identities-methods unit: config CRUD and login of every identity
# auth method except Token Auth and Universal Auth. Start port/shadowdiff/run.sh first.
#
# Instance bootstrap and identity create are other units' routes, so the seed is written on the
# TS backend and its database is copied over the Go one; both backends share AUTH_SECRET and
# ENCRYPTION_KEY, so tokens work on both. The bootstrap works once per instance, so each run
# needs a fresh run.sh.
#
# Usage: PG_CONTAINER=<postgres container> port/parity/machine-identities-methods.sh
set -euo pipefail
TS=${TS:-http://127.0.0.1:4100}
PROXY=${PROXY:-http://127.0.0.1:8080}
PG_CONTAINER=${PG_CONTAINER:-shadow-pg}
PG_USER=${PG_USER:-postgres}

pg() { docker exec -i "$PG_CONTAINER" "$@"; }
db_like() { pg psql -U "$PG_USER" -Atc "SELECT datname FROM pg_database WHERE datname LIKE '$1' ORDER BY datname DESC LIMIT 1"; }
field() { python3 -c "import json,sys; d=json.load(sys.stdin)
for k in sys.argv[1].split('.'): d=d[k]
print(d)" "$1"; }
json_string() { python3 -c "import json,sys; print(json.dumps(sys.stdin.read()))"; }
call() { # call <base> <method> <path> [json body] ; uses $TOKEN when set
  local base=$1 method=$2 path=$3 body=${4-}
  local args=(-s -m 60 -X "$method" "$base$path" -H 'content-type: application/json')
  [ -n "${TOKEN-}" ] && args+=(-H "authorization: Bearer $TOKEN")
  [ -n "$body" ] && args+=(-d "$body")
  curl "${args[@]}"
}
step() { echo "== $1 $2" >&2; call "$PROXY" "$@" >&2; echo >&2; }
new_identity() { call "$TS" POST /api/v1/identities "{\"name\":\"parity-$1\",\"organizationId\":\"$ORG_ID\",\"role\":\"${2:-member}\"}" | field identity.id; }

METHODS=(aws gcp azure alicloud oci jwt oidc kubernetes ldap tls-cert spiffe)

TS_DB=$(db_like 'shadow_ts_%')
GO_DB=$(db_like 'shadow_go_%')

ADMIN_PASSWORD=$(openssl rand -hex 16)
TOKEN= bootstrap=$(call "$TS" POST /api/v1/admin/bootstrap "{\"email\":\"parity@example.com\",\"password\":\"$ADMIN_PASSWORD\",\"organization\":\"Parity Org\"}")
ADMIN_TOKEN=$(echo "$bootstrap" | field identity.credentials.token)
TOKEN=$ADMIN_TOKEN
ORG_ID=$(echo "$bootstrap" | field organization.id)
declare -A IDENTITY
for method in "${METHODS[@]}"; do IDENTITY[$method]=$(new_identity "$method"); done
BARE_ID=$(new_identity bare)
OUTSIDER_ID=$(new_identity outsider no-access)
call "$TS" POST "/api/v1/auth/token-auth/identities/$OUTSIDER_ID" '{}' >/dev/null
OUTSIDER_TOKEN=$(call "$TS" POST "/api/v1/auth/token-auth/identities/$OUTSIDER_ID/tokens" '{}' | field accessToken)

pg psql -U "$PG_USER" -qc "DROP DATABASE $GO_DB WITH (FORCE)" -c "CREATE DATABASE $GO_DB" >/dev/null
pg sh -c "pg_dump -U $PG_USER $TS_DB | psql -q -U $PG_USER -d $GO_DB" >/dev/null

MISSING=00000000-0000-4000-8000-000000000000
CA_CERT=$(openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -keyout /dev/null -subj "/CN=Parity CA" -days 2 2>/dev/null | json_string)
PUBLIC_KEY='"-----BEGIN PUBLIC KEY-----\nMFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEX8FBrIu52zQHx0xUlf3eE/FEJnUi\nGefAxXJw2z9VkQ7MsyjaLi1w28knkMVwOeEcBsCabGDMYE50zh0Z3hRARQ==\n-----END PUBLIC KEY-----\n"'
SPIFFE_BUNDLE=$(echo -n '{"keys":[{"kty":"EC","x":"X8FBrIu52zQHx0xUlf3eE_FEJnUiGefAxXJw2z9VkQ4","y":"zLMo2i4tcNvJJ5DFcDnhHAbAmmxgzGBOdM4dGd4UQEU","crv":"P-256","kid":"parity-1","use":"jwt-svid","alg":"ES256"}]}' | json_string)
b64url() { openssl base64 -A | tr '+/' '-_' | tr -d '='; }
# A JWT-SVID shaped token whose signature no configured key made.
BOGUS_JWT=$(echo -n '{"alg":"ES256","kid":"parity-1"}' | b64url).$(echo -n '{"sub":"spiffe://example.org/x","aud":"infisical","exp":4102444800}' | b64url).$(head -c 64 /dev/zero | b64url)

declare -A ATTACH UPDATE INVALID LOGIN
ATTACH[aws]='{"allowedPrincipalArns":"arn:aws:iam::123456789012:role/parity","allowedAccountIds":"123456789012","accessTokenTTL":600,"accessTokenMaxTTL":3600}'
UPDATE[aws]='{"allowedAccountIds":"123456789012, 210987654321","stsEndpoint":"https://sts.us-east-1.amazonaws.com/","accessTokenNumUsesLimit":3}'
INVALID[aws]='{"allowedAccountIds":"not-an-account"}'
LOGIN[aws]='"iamHttpRequestMethod":"POST","iamRequestBody":"QWN0aW9uPUdldENhbGxlcklkZW50aXR5JlZlcnNpb249MjAxMS0wNi0xNQ==","iamRequestHeaders":"e30="'

ATTACH[gcp]='{"type":"iam","allowedServiceAccounts":"parity@parity.iam.gserviceaccount.com","allowedProjects":"","allowedZones":""}'
UPDATE[gcp]='{"type":"gce","allowedProjects":"parity","allowedZones":"us-west2-a, us-central1-a"}'
INVALID[gcp]='{"type":"workload"}'
LOGIN[gcp]="\"jwt\":\"$BOGUS_JWT\""

ATTACH[azure]='{"tenantId":"11111111-2222-4333-8444-555555555555","resource":"https://management.azure.com/","allowedServicePrincipalIds":""}'
UPDATE[azure]='{"allowedServicePrincipalIds":"66666666-2222-4333-8444-555555555555, 77777777-2222-4333-8444-555555555555"}'
INVALID[azure]='{"resource":"https://management.azure.com/"}'
LOGIN[azure]="\"jwt\":\"$BOGUS_JWT\""

ATTACH[alicloud]='{"allowedArns":"acs:ram::5123456789012345:role/parity"}'
UPDATE[alicloud]='{"allowedArns":"acs:ram::5123456789012345:role/parity, acs:ram::5123456789012345:user/parity"}'
INVALID[alicloud]='{"allowedArns":"arn:aws:iam::123456789012:role/parity"}'
LOGIN[alicloud]='"Action":"GetCallerIdentity","Format":"JSON","Version":"2015-04-01","AccessKeyId":"parity","SignatureMethod":"HMAC-SHA1","Timestamp":"2027-01-01T00:00:00Z","SignatureVersion":"1.0","SignatureNonce":"parity","Signature":"parity"'

ATTACH[oci]='{"tenancyOcid":"ocid1.tenancy.oc1..aaaaaaaaparity","allowedUsernames":"parity"}'
UPDATE[oci]='{"allowedUsernames":"parity, parity-two","accessTokenTTL":120}'
INVALID[oci]='{"tenancyOcid":"not-an-ocid"}'
LOGIN[oci]='"userOcid":"ocid1.user.oc1..aaaaaaaaparity","headers":{"authorization":"Signature parity","host":"identity.us-ashburn-1.oraclecloud.com","x-date":"Fri, 01 Jan 2027 00:00:00 GMT"}'

ATTACH[jwt]="{\"configurationType\":\"static\",\"publicKeys\":[$PUBLIC_KEY],\"boundIssuer\":\"https://issuer.example.org\",\"boundAudiences\":\"infisical\",\"boundClaims\":{\"team\":\"parity\"},\"boundSubject\":\"parity\"}"
UPDATE[jwt]='{"configurationType":"jwks","jwksUrl":"https://issuer.example.org/jwks.json","boundAudiences":"infisical, vault","boundClaims":{},"boundSubject":""}'
INVALID[jwt]='{"configurationType":"static","publicKeys":[],"boundIssuer":"","boundAudiences":"","boundClaims":{},"boundSubject":""}'
LOGIN[jwt]="\"jwt\":\"$BOGUS_JWT\""

ATTACH[oidc]='{"oidcDiscoveryUrl":"https://token.actions.githubusercontent.com","boundIssuer":"https://token.actions.githubusercontent.com","boundAudiences":"infisical","boundClaims":{"repository":"parity/parity"},"claimMetadataMapping":{"repo":"repository"},"boundSubject":"repo:parity/parity:ref:refs/heads/main"}'
UPDATE[oidc]='{"boundAudiences":"","boundClaims":{"repository":"parity/*"},"boundSubject":""}'
INVALID[oidc]='{"oidcDiscoveryUrl":"not a url","boundIssuer":"x","boundClaims":{}}'
LOGIN[oidc]="\"jwt\":\"$BOGUS_JWT\""

ATTACH[kubernetes]="{\"kubernetesHost\":\"https://kubernetes.example.org\",\"caCert\":$CA_CERT,\"tokenReviewerJwt\":\"$BOGUS_JWT\",\"tokenReviewMode\":\"api\",\"allowedNamespaces\":\"default\",\"allowedNames\":\"parity\",\"allowedAudience\":\"infisical\"}"
UPDATE[kubernetes]='{"allowedNamespaces":"default, parity","allowedNames":"","allowedAudience":""}'
INVALID[kubernetes]='{"kubernetesHost":"kubernetes.example.org/path with space","allowedNamespaces":"","allowedNames":"","tokenReviewMode":"api"}'
LOGIN[kubernetes]="\"jwt\":\"$BOGUS_JWT\""

ATTACH[ldap]='{"url":"ldaps://ldap.example.org:636","bindDN":"cn=admin,dc=example,dc=org","bindPass":"parity","searchBase":"dc=example,dc=org","searchFilter":"(uid={{username}})","allowedFields":[{"key":"uid","value":"parity"}]}'
UPDATE[ldap]='{"searchFilter":"(cn={{username}})","allowedFields":[]}'
INVALID[ldap]='{"url":"ldaps://ldap.example.org:636","bindDN":"cn=admin","bindPass":"parity","searchBase":"dc=example","searchFilter":"(uid="}'
LOGIN[ldap]='"username":"parity","password":"parity"'

ATTACH[tls-cert]="{\"caCertificate\":$CA_CERT,\"allowedCommonNames\":\"parity.example.org, api.example.org\"}"
UPDATE[tls-cert]='{"allowedCommonNames":"parity.example.org","accessTokenTTL":300}'
INVALID[tls-cert]='{"caCertificate":"not a certificate"}'
LOGIN[tls-cert]='"organizationSlug":"parity-org"'

ATTACH[spiffe]="{\"trustDomain\":\"example.org\",\"allowedSpiffeIds\":\"spiffe://example.org/ns/*/sa/parity\",\"allowedAudiences\":\"infisical\",\"trustBundleDistribution\":{\"profile\":\"static\",\"bundle\":$SPIFFE_BUNDLE}}"
UPDATE[spiffe]='{"allowedSpiffeIds":"spiffe://example.org/**","allowedAudiences":"infisical, vault","trustBundleDistribution":{"profile":"https_web_bundle","endpointUrl":"https://spire.example.org/bundle","refreshHintSeconds":600}}'
INVALID[spiffe]='{"trustDomain":"example.org/path","allowedSpiffeIds":"spiffe://example.org/**","allowedAudiences":"infisical","trustBundleDistribution":{"profile":"https_web_bundle","endpointUrl":"http://spire.example.org"}}'
LOGIN[spiffe]="\"jwt\":\"$BOGUS_JWT\""

for method in "${METHODS[@]}"; do
  base=/api/v1/auth/$method-auth
  id=${IDENTITY[$method]}
  config=$base/identities/$id

  # Before the method is attached
  step GET "$config"
  step PATCH "$config" "${UPDATE[$method]}"
  step DELETE "$config"
  step POST "$base/login" "{\"identityId\":\"$id\",${LOGIN[$method]}}"

  # Attach and its rejections
  TOKEN= step POST "$config" "${ATTACH[$method]}"
  TOKEN=$OUTSIDER_TOKEN step POST "$config" "${ATTACH[$method]}"
  step POST "$config" "${INVALID[$method]}"
  step POST "$config" '{}'
  step POST "$config" "${ATTACH[$method]%\}},\"accessTokenTTL\":7200,\"accessTokenMaxTTL\":3600}"
  step POST "$config" "${ATTACH[$method]%\}},\"accessTokenTrustedIps\":[{\"ipAddress\":\"not-an-ip\"}]}"
  step POST "$base/identities/$MISSING" "${ATTACH[$method]}"
  step POST "$base/identities/not-a-uuid" "${ATTACH[$method]}"
  step GET "$config"
  step POST "$config" "${ATTACH[$method]}"
  step POST "$config" "${ATTACH[$method]}"
  step GET "$config"

  # Read and update
  TOKEN= step GET "$config"
  TOKEN=$OUTSIDER_TOKEN step GET "$config"
  step GET "$base/identities/$MISSING"
  step GET "$base/identities/$BARE_ID"
  TOKEN= step PATCH "$config" "${UPDATE[$method]}"
  TOKEN=$OUTSIDER_TOKEN step PATCH "$config" "${UPDATE[$method]}"
  step PATCH "$config" '{"accessTokenTTL":7200,"accessTokenMaxTTL":3600}'
  step PATCH "$config" '{"accessTokenTrustedIps":[]}'
  step PATCH "$config" "${INVALID[$method]}"
  step PATCH "$base/identities/$MISSING" "${UPDATE[$method]}"
  step GET "$config"
  step PATCH "$config" "${UPDATE[$method]}"
  step PATCH "$config" '{}'
  step PATCH "$config" '{"accessTokenTTL":60,"accessTokenMaxTTL":0,"accessTokenTrustedIps":[{"ipAddress":"10.0.0.0/8"}]}'
  step GET "$config"

  # Login refusals; a successful login needs the provider itself
  step POST "$base/login" '{}'
  step POST "$base/login" "{\"identityId\":\"not-a-uuid\",${LOGIN[$method]}}"
  step POST "$base/login" "{\"identityId\":\"$MISSING\",${LOGIN[$method]}}"
  step POST "$base/login" "{\"identityId\":\"$BARE_ID\",${LOGIN[$method]}}"
  step POST "$base/login" "{\"identityId\":\"$id\",${LOGIN[$method]}}"
  step POST "$base/login" "{\"identityId\":\"$id\",\"organizationSlug\":\"Not A Slug\",${LOGIN[$method]}}"

  if [ "$method" = ldap ]; then
    step POST "$config/clear-lockouts"
    TOKEN= step POST "$config/clear-lockouts"
    step POST "$base/identities/$MISSING/clear-lockouts"
    step POST "$base/identities/$BARE_ID/clear-lockouts"
  fi
  if [ "$method" = spiffe ]; then
    TOKEN= step POST "$config/refresh-bundle"
    step POST "$config/refresh-bundle"
    step POST "$base/identities/$BARE_ID/refresh-bundle"
    step PATCH "$config" "{\"trustBundleDistribution\":{\"profile\":\"static\",\"bundle\":$SPIFFE_BUNDLE}}"
    step POST "$config/refresh-bundle"
    step PATCH "$config" '{"trustBundleDistribution":{"profile":"static","bundle":"{\"keys\":[]}"}}'
    step GET "$config"
  fi

  # Revoke
  TOKEN= step DELETE "$config"
  TOKEN=$OUTSIDER_TOKEN step DELETE "$config"
  step DELETE "$base/identities/$MISSING"
  step GET "$config"
  step DELETE "$config"
  step DELETE "$config"
  step GET "$config"
done

echo "== summary" >&2
curl -s "$PROXY/__shadow/summary" | python3 -c "import json,sys
for route, c in sorted(json.load(sys.stdin).items()):
    if '-auth' in route and c['Mismatch']: print(c['Mismatch'], 'of', c['Total'], 'differ:', route)"
