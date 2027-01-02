#!/usr/bin/env bash
# Parity run for the machine-identities-core unit. Start port/shadowdiff/run.sh first.
#
# Routes the Go backend does not serve yet (instance bootstrap, identity create) cannot seed both
# sides through the proxy, so the seed is written on the TS backend and its database is copied
# over the Go one; both backends share AUTH_SECRET and ENCRYPTION_KEY, so tokens work on both.
#
# The bootstrap works once per instance, so each run needs a fresh run.sh.
#
# Usage: PG_CONTAINER=<postgres container> port/parity/machine-identities-core.sh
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
call() { # call <base> <method> <path> [json body] ; uses $TOKEN when set
  local base=$1 method=$2 path=$3 body=${4-}
  local args=(-s -X "$method" "$base$path" -H 'content-type: application/json')
  [ -n "${TOKEN-}" ] && args+=(-H "authorization: Bearer $TOKEN")
  [ -n "$body" ] && args+=(-d "$body")
  curl "${args[@]}"
}
step() { echo "== $1 $2" >&2; call "$PROXY" "$@"; echo >&2; }

TS_DB=$(db_like 'shadow_ts_%')
GO_DB=$(db_like 'shadow_go_%')

ADMIN_PASSWORD=$(openssl rand -hex 16)
TOKEN= bootstrap=$(call "$TS" POST /api/v1/admin/bootstrap "{\"email\":\"parity@example.com\",\"password\":\"$ADMIN_PASSWORD\",\"organization\":\"Parity Org\"}")
TOKEN=$(echo "$bootstrap" | field identity.credentials.token)
ORG_ID=$(echo "$bootstrap" | field organization.id)
IDENTITY_ID=$(call "$TS" POST /api/v1/identities "{\"name\":\"parity-token-auth\",\"organizationId\":\"$ORG_ID\",\"role\":\"member\"}" | field identity.id)
BARE_ID=$(call "$TS" POST /api/v1/identities "{\"name\":\"parity-bare\",\"organizationId\":\"$ORG_ID\",\"role\":\"no-access\"}" | field identity.id)
DELETE_ID=$(call "$TS" POST /api/v1/identities "{\"name\":\"parity-delete\",\"organizationId\":\"$ORG_ID\",\"role\":\"member\"}" | field identity.id)
PROTECTED_ID=$(call "$TS" POST /api/v1/identities "{\"name\":\"parity-protected\",\"organizationId\":\"$ORG_ID\",\"role\":\"member\",\"hasDeleteProtection\":true}" | field identity.id)
ORG_OWNED_ID=$(call "$TS" POST /api/v1/identities "{\"name\":\"parity-org-owned\",\"organizationId\":\"$ORG_ID\",\"role\":\"no-access\",\"metadata\":[{\"key\":\"team\",\"value\":\"infra\"}]}" | field identity.id)
call "$TS" POST "/api/v1/auth/token-auth/identities/$ORG_OWNED_ID" '{}' >/dev/null
SELF_ID=$(call "$TS" POST /api/v1/identities "{\"name\":\"parity-self\",\"organizationId\":\"$ORG_ID\",\"role\":\"member\"}" | field identity.id)
call "$TS" POST "/api/v1/auth/token-auth/identities/$SELF_ID" '{}' >/dev/null
SELF_TOKEN=$(call "$TS" POST "/api/v1/auth/token-auth/identities/$SELF_ID/tokens" '{}' | field accessToken)

# Service tokens are created by users only, so the admin user signs in for a JWT.
IDENTITY_TOKEN=$TOKEN
TOKEN= login=$(call "$TS" POST /api/v3/auth/login "{\"email\":\"parity@example.com\",\"password\":\"$ADMIN_PASSWORD\"}")
TOKEN=$(echo "$login" | field accessToken)
USER_TOKEN=$(call "$TS" POST /api/v3/auth/select-organization "{\"organizationId\":\"$ORG_ID\"}" | field token)
TOKEN=$USER_TOKEN
PROJECT_ID=$(call "$TS" POST /api/v2/workspace '{"projectName":"parity-project","slug":"parity-project"}' | field project.id)
st_body() { echo "{\"name\":\"$1\",\"workspaceId\":\"$PROJECT_ID\",\"scopes\":[{\"environment\":\"dev\",\"secretPath\":\"/app/\"}],\"encryptedKey\":\"k\",\"iv\":\"i\",\"tag\":\"t\",\"expiresIn\":${2:-null},\"permissions\":$3}"; }
seeded_st=$(call "$TS" POST /api/v2/service-token "$(st_body seeded 3600 '["read"]')")
SERVICE_TOKEN=$(echo "$seeded_st" | field serviceToken)
SERVICE_TOKEN_ID=$(echo "$seeded_st" | field serviceTokenData.id)
PROJECT_OWNED_ID=$(call "$TS" POST "/api/v1/projects/$PROJECT_ID/identities" '{"name":"parity-project-owned","metadata":[{"key":"team","value":"infra"}]}' | field identity.id)
PROJECT_PROTECTED_ID=$(call "$TS" POST "/api/v1/projects/$PROJECT_ID/identities" '{"name":"parity-project-protected","hasDeleteProtection":true}' | field identity.id)
TOKEN=$IDENTITY_TOKEN

pg psql -U "$PG_USER" -qc "DROP DATABASE $GO_DB WITH (FORCE)" -c "CREATE DATABASE $GO_DB" >/dev/null
pg sh -c "pg_dump -U $PG_USER $TS_DB | psql -q -U $PG_USER -d $GO_DB" >/dev/null
# The identity list has no ORDER BY, so both sides get the same physical row order to list from.
for db in "$TS_DB" "$GO_DB"; do pg psql -U "$PG_USER" -d "$db" -qc "CLUSTER identities USING identities_pkey" >/dev/null; done

MISSING=00000000-0000-4000-8000-000000000000
base=/api/v1/auth/token-auth

# Token Auth configuration
step GET "$base/identities/$IDENTITY_ID"
step PATCH "$base/identities/$IDENTITY_ID" '{"accessTokenTTL":60}'
step DELETE "$base/identities/$IDENTITY_ID"
step POST "$base/identities/$IDENTITY_ID/tokens" '{}'
step GET "$base/identities/$IDENTITY_ID/tokens"
step POST "$base/identities/$IDENTITY_ID" '{"accessTokenTTL":7200,"accessTokenMaxTTL":3600}'
step POST "$base/identities/$IDENTITY_ID" '{"accessTokenTTL":-1}'
step POST "$base/identities/$IDENTITY_ID" '{"accessTokenTrustedIps":[]}'
step POST "$base/identities/$IDENTITY_ID" '{"accessTokenTrustedIps":[{"ipAddress":"not-an-ip"}]}'
step POST "$base/identities/$MISSING" '{}'
step POST "$base/identities/$IDENTITY_ID" '{"accessTokenTTL":600,"accessTokenMaxTTL":3600,"accessTokenNumUsesLimit":5}'
step POST "$base/identities/$IDENTITY_ID" '{}'
step GET "$base/identities/$IDENTITY_ID"
step PATCH "$base/identities/$IDENTITY_ID" '{"accessTokenTTL":7200}'
step PATCH "$base/identities/$IDENTITY_ID" '{"accessTokenTTL":120,"accessTokenTrustedIps":[{"ipAddress":"0.0.0.0/0"}]}'
step GET "$base/identities/$IDENTITY_ID"
step POST "$base/identities/$BARE_ID" '{}'
step GET "$base/identities/$BARE_ID"

# Tokens
created=$(step POST "$base/identities/$IDENTITY_ID/tokens" '{"name":"parity"}')
TOKEN_ID=$(echo "$created" | field tokenData.id)
step POST "$base/identities/$IDENTITY_ID/tokens" '{"organizationSlug":"Not A Slug"}'
step POST "$base/identities/$IDENTITY_ID/tokens" '{"organizationSlug":"missing-sub-org"}'
step GET "$base/identities/$IDENTITY_ID/tokens"
step GET "$base/identities/$IDENTITY_ID/tokens?limit=0"
step GET "$base/identities/$IDENTITY_ID/tokens?offset=1&limit=1"
step GET "$base/tokens/$TOKEN_ID"
step GET "$base/identities/$IDENTITY_ID/tokens/$TOKEN_ID"
step GET "$base/tokens/$MISSING"
step GET "$base/tokens/not-a-uuid"
step PATCH "$base/tokens/$TOKEN_ID" '{"name":"renamed"}'
step PATCH "$base/tokens/$TOKEN_ID" '{}'
step PATCH "$base/tokens/$MISSING" '{"name":"renamed"}'
step GET "$base/tokens/$TOKEN_ID"
step POST "$base/tokens/$TOKEN_ID/revoke"
step POST "$base/tokens/$TOKEN_ID/revoke"
step GET "$base/tokens/$TOKEN_ID"

# The created token authenticates as the identity, which may not manage auth.
ADMIN_TOKEN=$TOKEN
TOKEN=$(step POST "$base/identities/$IDENTITY_ID/tokens" '{}' | field accessToken)
step GET "$base/identities/$IDENTITY_ID"
step POST "$base/identities/$BARE_ID/tokens" '{}'
step DELETE "$base/identities/$IDENTITY_ID"
step POST /api/v1/auth/token/renew "{\"accessToken\":\"$TOKEN\"}"
TOKEN=
step GET "$base/identities/$IDENTITY_ID"
step POST "$base/identities/$IDENTITY_ID" '{}'
TOKEN=$ADMIN_TOKEN

# Removal takes the tokens with it.
step DELETE "$base/identities/$IDENTITY_ID"
step DELETE "$base/identities/$IDENTITY_ID"
step GET "$base/identities/$IDENTITY_ID"
step GET "$base/identities/$IDENTITY_ID/tokens"
step DELETE "$base/identities/$BARE_ID"

# Universal Auth configuration
ua=/api/v1/auth/universal-auth
step GET "$ua/identities/$IDENTITY_ID"
step PATCH "$ua/identities/$IDENTITY_ID" '{"accessTokenTTL":60}'
step DELETE "$ua/identities/$IDENTITY_ID"
step POST "$ua/identities/$IDENTITY_ID/client-secrets" '{}'
step GET "$ua/identities/$IDENTITY_ID/client-secrets"
step POST "$ua/identities/$IDENTITY_ID/clear-lockouts"
step POST "$ua/identities/$IDENTITY_ID" '{"accessTokenTTL":7200,"accessTokenMaxTTL":3600}'
step POST "$ua/identities/$IDENTITY_ID" '{"lockoutThreshold":0}'
step POST "$ua/identities/$IDENTITY_ID" '{"clientSecretTrustedIps":[{"ipAddress":"not-an-ip"}]}'
step POST "$ua/identities/$MISSING" '{}'
step POST "$ua/identities/$IDENTITY_ID" '{"accessTokenTTL":600,"accessTokenMaxTTL":3600,"accessTokenNumUsesLimit":5,"lockoutThreshold":2}'
step POST "$ua/identities/$IDENTITY_ID" '{}'
step GET "$ua/identities/$IDENTITY_ID"
step PATCH "$ua/identities/$IDENTITY_ID" '{"accessTokenTTL":7200}'
step PATCH "$ua/identities/$IDENTITY_ID" '{"accessTokenTTL":120,"lockoutEnabled":false,"clientSecretTrustedIps":[{"ipAddress":"10.0.0.0/8"}]}'
step PATCH "$ua/identities/$IDENTITY_ID" '{"clientSecretTrustedIps":[{"ipAddress":"0.0.0.0/0"},{"ipAddress":"::/0"}],"lockoutEnabled":true}'
step GET "$ua/identities/$IDENTITY_ID"
step GET "$ua/identities/$BARE_ID"

# Client secrets
created=$(step POST "$ua/identities/$IDENTITY_ID/client-secrets" '{"description":"parity","numUsesLimit":2,"ttl":3600}')
SECRET_ID=$(echo "$created" | field clientSecretData.id)
step POST "$ua/identities/$IDENTITY_ID/client-secrets" '{"ttl":-1}'
step POST "$ua/identities/$IDENTITY_ID/client-secrets" '{"description":"second"}'
step POST "$ua/identities/$BARE_ID/client-secrets" '{}'
step GET "$ua/identities/$IDENTITY_ID/client-secrets"
step GET "$ua/identities/$IDENTITY_ID/client-secrets/$SECRET_ID"
step GET "$ua/identities/$IDENTITY_ID/client-secrets/$MISSING"
step GET "$ua/identities/$BARE_ID/client-secrets/$SECRET_ID"
step POST "$ua/identities/$IDENTITY_ID/clear-lockouts"
step POST "$ua/identities/$IDENTITY_ID/client-secrets/$SECRET_ID/revoke"
step POST "$ua/identities/$IDENTITY_ID/client-secrets/$MISSING/revoke"
step GET "$ua/identities/$IDENTITY_ID/client-secrets/$SECRET_ID"
step GET "$ua/identities/$IDENTITY_ID/client-secrets"
TOKEN=
step GET "$ua/identities/$IDENTITY_ID/client-secrets"
step POST "$ua/login" '{"clientId":"'$MISSING'","clientSecret":"nope"}'
TOKEN=$ADMIN_TOKEN
step DELETE "$ua/identities/$IDENTITY_ID"
step DELETE "$ua/identities/$IDENTITY_ID"
step GET "$ua/identities/$IDENTITY_ID"

# Identity status and details
ids=/api/v1/identities
step GET "$ids/details"
step PATCH "$ids/$BARE_ID/status" '{}'
step PATCH "$ids/not-a-uuid/status" '{"isDisabled":true}'
step PATCH "$ids/$MISSING/status" '{"isDisabled":true}'
step PATCH "$ids/$BARE_ID/status" '{"isDisabled":true}'
step PATCH "$ids/$BARE_ID/status" '{"isDisabled":true}'
step PATCH "$ids/$BARE_ID/status" '{"isDisabled":false}'
TOKEN=$SELF_TOKEN
step GET "$ids/details"
step PATCH "$ids/$SELF_ID/status" '{"isDisabled":true}'
step PATCH "$ids/$BARE_ID/status" '{"isDisabled":true}'
TOKEN=
step GET "$ids/details"
step PATCH "$ids/$BARE_ID/status" '{"isDisabled":true}'
TOKEN=$ADMIN_TOKEN
step PATCH "$ids/$SELF_ID/status" '{"isDisabled":true}'
TOKEN=$SELF_TOKEN
step GET "$ids/details"

# Identity create: validation, rejections, then creates on both sides (ids differ per side).
TOKEN=$ADMIN_TOKEN
step POST "$ids" '{}'
step POST "$ids" "{\"name\":\"\",\"organizationId\":\"$ORG_ID\"}"
step POST "$ids" "{\"name\":\"parity-created\",\"organizationId\":\"$ORG_ID\",\"role\":\"\"}"
step POST "$ids" "{\"name\":\"parity-created\",\"organizationId\":\"$MISSING\"}"
step POST "$ids" "{\"name\":\"parity-created\",\"organizationId\":\"$ORG_ID\",\"role\":\"no-such-role\"}"
step POST "$ids" "{\"name\":\"parity-created\",\"organizationId\":\"$ORG_ID\",\"metadata\":[{\"key\":\" \",\"value\":\"v\"}]}"
step POST "$ids" "{\"name\":\"parity-created\",\"organizationId\":\"$ORG_ID\"}"
step POST "$ids" "{\"name\":\" parity-created-full \",\"organizationId\":\"$ORG_ID\",\"role\":\"admin\",\"hasDeleteProtection\":true,\"isDisabled\":true,\"metadata\":[{\"key\":\" team \",\"value\":\"infra\"}]}"
TOKEN=
step POST "$ids" "{\"name\":\"parity-created\",\"organizationId\":\"$ORG_ID\"}"

# Identity update and delete.
TOKEN=$ADMIN_TOKEN
step PATCH "$ids/$MISSING" '{"name":"x"}'
step PATCH "$ids/$DELETE_ID" '{"role":""}'
step PATCH "$ids/$DELETE_ID" '{"role":"no-such-role"}'
step PATCH "$ids/$DELETE_ID" '{"metadata":[{"key":"k","value":""}]}'
step PATCH "$ids/$DELETE_ID" '{}'
step PATCH "$ids/$DELETE_ID" '{"name":" parity-renamed ","role":"admin","hasDeleteProtection":true,"metadata":[{"key":"team","value":"infra"}]}'
step PATCH "$ids/$DELETE_ID" '{"hasDeleteProtection":false}'
step DELETE "$ids/$DELETE_ID"
step PATCH "$ids/$DELETE_ID" '{"name":"parity-delete","hasDeleteProtection":false,"role":"member","metadata":[]}'
step PATCH "$ids/$DELETE_ID" '{"name":""}'
TOKEN=
step PATCH "$ids/$DELETE_ID" '{"name":"x"}'
step DELETE "$ids/$DELETE_ID"
TOKEN=$ADMIN_TOKEN
step DELETE "$ids/$MISSING"
step DELETE "$ids/$PROTECTED_ID"
step DELETE "$ids/$DELETE_ID"
step DELETE "$ids/$DELETE_ID"
step PATCH "$ids/$DELETE_ID" '{"name":"x"}'

# Service tokens. The bearer and id of a created token are random on each side, so only seeded tokens are read back.
st=/api/v2/service-token
TOKEN=$USER_TOKEN
step POST "$st" "$(st_body parity-rw null '["read","write"]')"
step POST "$st" "$(st_body parity-expiring 60 '["read"]')"
step POST "$st" "$(st_body parity-none 0 '[]')"
step POST "$st" "{\"name\":\"x\",\"workspaceId\":\"$PROJECT_ID\",\"scopes\":[],\"encryptedKey\":\"k\",\"iv\":\"i\",\"tag\":\"t\",\"expiresIn\":null,\"permissions\":[\"read\"]}"
step POST "$st" "{\"name\":\"x\",\"workspaceId\":\"$PROJECT_ID\",\"scopes\":[{\"environment\":\"nope\",\"secretPath\":\"/\"}],\"encryptedKey\":\"k\",\"iv\":\"i\",\"tag\":\"t\",\"expiresIn\":null,\"permissions\":[\"read\"]}"
step POST "$st" "{\"name\":\"x\",\"workspaceId\":\"$MISSING\",\"scopes\":[{\"environment\":\"dev\",\"secretPath\":\"/\"}],\"encryptedKey\":\"k\",\"iv\":\"i\",\"tag\":\"t\",\"expiresIn\":null,\"permissions\":[\"read\"]}"
step POST "$st" "$(st_body bad-permission null '["admin"]')"
step POST "$st" '{"name":"x"}'
step GET "$st"
TOKEN=$SELF_TOKEN
step POST "$st" "$(st_body as-identity null '["read"]')"
step DELETE "$st/$SERVICE_TOKEN_ID"
TOKEN=
step GET "$st"
step POST "$st" "$(st_body anonymous null '["read"]')"
step DELETE "$st/$SERVICE_TOKEN_ID"
TOKEN=$SERVICE_TOKEN
step GET "$st"
step DELETE "$st/$SERVICE_TOKEN_ID"
TOKEN=$USER_TOKEN
step DELETE "$st/$MISSING"
step DELETE "$st/$SERVICE_TOKEN_ID"
step DELETE "$st/$SERVICE_TOKEN_ID"
TOKEN=$SERVICE_TOKEN
step GET "$st"
TOKEN=$ADMIN_TOKEN

curl -s "$PROXY/__shadow/summary"

# Organization identities: the org's own identities, for users only. Created ids differ per side.
org=/api/v1/organization/identities
TOKEN=$USER_TOKEN
step GET "$org"
step GET "$org?search=parity-org&limit=5&offset=0"
step GET "$org?search=%25"
step GET "$org?limit=1&offset=1000"
step GET "$org?limit=0"
step GET "$org?limit=1001"
step GET "$org?offset=-1"
step GET "$org/$ORG_OWNED_ID"
step GET "$org/$MISSING"
step GET "$org/not-a-uuid"
step POST "$org" '{}'
step POST "$org" '{"name":" "}'
step POST "$org" '{"name":"parity-org-created","metadata":[{"key":"","value":"v"}]}'
step POST "$org" '{"name":"parity-org-created"}'
step POST "$org" '{"name":" parity-org-created-full ","hasDeleteProtection":true,"isDisabled":true,"metadata":[{"key":" team ","value":"infra"}]}'
step PATCH "$org/$MISSING" '{"name":"x"}'
step PATCH "$org/$ORG_OWNED_ID" '{"name":""}'
step PATCH "$org/$ORG_OWNED_ID" '{}'
step PATCH "$org/$ORG_OWNED_ID" '{"name":" parity-org-renamed ","hasDeleteProtection":true,"metadata":[{"key":"env","value":"prod"}]}'
step GET "$org/$ORG_OWNED_ID"
step DELETE "$org/$ORG_OWNED_ID"
step PATCH "$org/$ORG_OWNED_ID/status" '{}'
step PATCH "$org/not-a-uuid/status" '{"isDisabled":true}'
step PATCH "$org/$MISSING/status" '{"isDisabled":true}'
step PATCH "$org/$ORG_OWNED_ID/status" '{"isDisabled":true}'
step PATCH "$org/$ORG_OWNED_ID/status" '{"isDisabled":false}'
step PATCH "$org/$ORG_OWNED_ID" '{"hasDeleteProtection":false,"metadata":[]}'
TOKEN=$SELF_TOKEN
step GET "$org"
step POST "$org" '{"name":"as-identity"}'
step DELETE "$org/$ORG_OWNED_ID"
TOKEN=
step GET "$org/$ORG_OWNED_ID"
step PATCH "$org/$ORG_OWNED_ID" '{"name":"x"}'
TOKEN=$USER_TOKEN
step DELETE "$org/$MISSING"
step DELETE "$org/$ORG_OWNED_ID"
step DELETE "$org/$ORG_OWNED_ID"
step GET "$org/$ORG_OWNED_ID"

# Project identities. Create and delete answer 501 in Go until Access Control's project membership writes are ported.
proj=/api/v1/projects/$PROJECT_ID/identities
TOKEN=$USER_TOKEN
step GET "$proj"
step GET "$proj?search=protected&limit=5&offset=0"
step GET "$proj?limit=1&offset=1000"
step GET "$proj?limit=0"
step GET "/api/v1/projects/$MISSING/identities"
step GET "$proj/$PROJECT_OWNED_ID"
step GET "$proj/$ORG_OWNED_ID"
step GET "$proj/$MISSING"
step GET "/api/v1/projects/$MISSING/identities/$PROJECT_OWNED_ID"
step POST "$proj" '{}'
step POST "$proj" '{"name":" "}'
step POST "$proj" '{"name":"parity-project-created"}'
step PATCH "$proj/$MISSING" '{"name":"x"}'
step PATCH "$proj/$PROJECT_OWNED_ID" '{"name":""}'
step PATCH "$proj/$PROJECT_OWNED_ID" '{}'
step PATCH "$proj/$PROJECT_OWNED_ID" '{"name":" parity-project-renamed ","hasDeleteProtection":true,"metadata":[{"key":"env","value":"prod"}]}'
step GET "$proj/$PROJECT_OWNED_ID"
step PATCH "$proj/$PROJECT_OWNED_ID" '{"hasDeleteProtection":false,"metadata":[]}'
step PATCH "$proj/$PROJECT_OWNED_ID/status" '{}'
step PATCH "$proj/not-a-uuid/status" '{"isDisabled":true}'
step PATCH "$proj/$MISSING/status" '{"isDisabled":true}'
step PATCH "$proj/$PROJECT_OWNED_ID/status" '{"isDisabled":true}'
step GET "$proj/$PROJECT_OWNED_ID"
step PATCH "$proj/$PROJECT_OWNED_ID/status" '{"isDisabled":false}'
step DELETE "$proj/$MISSING"
step DELETE "$proj/$PROJECT_PROTECTED_ID"
step DELETE "$proj/$PROJECT_OWNED_ID"
TOKEN=$SELF_TOKEN
step GET "$proj"
step PATCH "$proj/$PROJECT_OWNED_ID" '{"name":"x"}'
TOKEN=
step GET "$proj"
step POST "$proj" '{"name":"x"}'
