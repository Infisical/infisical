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

pg psql -U "$PG_USER" -qc "DROP DATABASE $GO_DB WITH (FORCE)" -c "CREATE DATABASE $GO_DB" >/dev/null
pg sh -c "pg_dump -U $PG_USER $TS_DB | psql -q -U $PG_USER -d $GO_DB" >/dev/null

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

curl -s "$PROXY/__shadow/summary"
