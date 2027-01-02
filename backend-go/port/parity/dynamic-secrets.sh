#!/usr/bin/env bash
# Parity run for the dynamic-secrets unit. Start port/shadowdiff/run.sh first.
#
# Instance bootstrap and project creation belong to other units, so the seed is written on the TS
# backend and its database copied over the Go one. TOTP is the provider exercised end to end because
# it needs no external service. The bootstrap works once per instance, so each run needs a fresh run.sh.
#
# Usage: PG_CONTAINER=<postgres container> port/parity/dynamic-secrets.sh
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
ORG_ID=$(echo "$bootstrap" | field organization.id)
IDENTITY_TOKEN=$(echo "$bootstrap" | field identity.credentials.token)
TOKEN= login=$(call "$TS" POST /api/v3/auth/login "{\"email\":\"parity@example.com\",\"password\":\"$ADMIN_PASSWORD\"}")
TOKEN=$(echo "$login" | field accessToken)
TOKEN=$(call "$TS" POST /api/v3/auth/select-organization "{\"organizationId\":\"$ORG_ID\"}" | field token)
USER_TOKEN=$TOKEN
call "$TS" POST /api/v2/workspace '{"projectName":"parity-project","slug":"parity-project"}' >/dev/null

pg psql -U "$PG_USER" -qc "DROP DATABASE $GO_DB WITH (FORCE)" -c "CREATE DATABASE $GO_DB" >/dev/null
pg sh -c "pg_dump -U $PG_USER $TS_DB | psql -q -U $PG_USER -d $GO_DB" >/dev/null

MISSING=00000000-0000-4000-8000-000000000000
loc='projectSlug=parity-project&environmentSlug=dev&path=%2F'
body_loc='"projectSlug":"parity-project","environmentSlug":"dev","path":"/"'
totp='{"type":"totp","inputs":{"configType":"manual","secret":"JBSWY3DPEHPK3PXP","period":30,"digits":6,"algorithm":"sha1"}}'
base=/api/v1/dynamic-secrets

TOKEN= step GET "$base?$loc"
TOKEN=$USER_TOKEN

# Dynamic secrets
step POST "$base" "{$body_loc,\"name\":\"totp-ds\",\"defaultTTL\":\"1h\",\"maxTTL\":\"2h\",\"provider\":$totp}"
step POST "$base" "{$body_loc,\"name\":\"totp-ds\",\"defaultTTL\":\"1h\",\"provider\":$totp}"
step POST "$base" "{$body_loc,\"name\":\"bad ttl\",\"defaultTTL\":\"forever\",\"provider\":$totp}"
step POST "$base" "{$body_loc,\"name\":\"too-long\",\"defaultTTL\":\"3h\",\"maxTTL\":\"2h\",\"provider\":$totp}"
step POST "$base" "{$body_loc,\"name\":\"bad-type\",\"defaultTTL\":\"1h\",\"provider\":{\"type\":\"nope\",\"inputs\":{}}}"
step POST "$base" "{\"projectSlug\":\"missing-project\",\"environmentSlug\":\"dev\",\"path\":\"/\",\"name\":\"x\",\"defaultTTL\":\"1h\",\"provider\":$totp}"
step POST "$base" "{\"projectSlug\":\"parity-project\",\"environmentSlug\":\"nope\",\"path\":\"/\",\"name\":\"x\",\"defaultTTL\":\"1h\",\"provider\":$totp}"
step GET "$base?$loc"
step GET "$base/totp-ds?$loc"
step GET "$base/missing-ds?$loc"
step PATCH "$base/totp-ds" "{$body_loc,\"data\":{\"defaultTTL\":\"30m\",\"newName\":\"totp-renamed\"}}"
step PATCH "$base/missing-ds" "{$body_loc,\"data\":{\"defaultTTL\":\"30m\"}}"
step GET "$base/totp-renamed?$loc"
step GET "$base/totp-renamed/leases?$loc"

# Leases
step POST "$base/leases" "{$body_loc,\"dynamicSecretName\":\"totp-renamed\"}"
LEASE_ID=$(TOKEN=$USER_TOKEN call "$TS" GET "$base/totp-renamed/leases?$loc" | field 'leases.0.id' 2>/dev/null || echo "$MISSING")
step POST "$base/leases" "{$body_loc,\"dynamicSecretName\":\"totp-renamed\",\"ttl\":\"3h\"}"
step POST "$base/leases" "{$body_loc,\"dynamicSecretName\":\"missing-ds\"}"
step GET "$base/totp-renamed/leases?$loc"
step GET "$base/leases/$LEASE_ID?$loc"
step GET "$base/leases/$MISSING?$loc"
step POST "$base/leases/$LEASE_ID/renew" "{$body_loc,\"ttl\":\"10m\"}"
step POST "$base/leases/$LEASE_ID/renew" "{$body_loc,\"ttl\":\"5h\"}"
step POST "$base/leases/kubernetes" "{$body_loc,\"dynamicSecretName\":\"totp-renamed\"}"
step DELETE "$base/leases/$LEASE_ID" "{$body_loc}"
step DELETE "$base/leases/$MISSING" "{$body_loc}"

# SSH CA and lookup routes
step GET "$base/ssh-ca-public-key/$MISSING"
step GET "$base/ssh-ca-setup/$MISSING"
step POST "$base/entra-id/users" '{"tenantId":"","applicationId":"a","clientSecret":"c","projectSlug":"parity-project"}'

# Identity actor
TOKEN=$IDENTITY_TOKEN
step GET "$base?$loc"
TOKEN=$USER_TOKEN

step DELETE "$base/totp-renamed" "{$body_loc}"
step DELETE "$base/missing-ds" "{$body_loc}"
step GET "$base?$loc"
