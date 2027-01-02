#!/usr/bin/env bash
# Parity run for the identity listings (org-management identity-listing router). Start
# port/shadowdiff/run.sh first. The seed is written on the TS backend and its database copied over the
# Go one, as in machine-identities-core.sh; each run needs a fresh run.sh.
#
# Usage: PG_CONTAINER=<postgres container> port/parity/identity-listing.sh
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
step() { echo "== $1 $2" >&2; call "$PROXY" "$@" | head -c 300; echo >&2; }
identity() { call "$TS" POST /api/v1/identities "{\"name\":\"$1\",\"organizationId\":\"$ORG_ID\",\"role\":\"$2\"$3}" | field identity.id; }

TS_DB=$(db_like 'shadow_ts_%')
GO_DB=$(db_like 'shadow_go_%')

TOKEN= bootstrap=$(call "$TS" POST /api/v1/admin/bootstrap "{\"email\":\"parity@example.com\",\"password\":\"$(openssl rand -hex 16)\",\"organization\":\"Parity Org\"}")
ORG_ID=$(echo "$bootstrap" | field organization.id)
TOKEN=$(echo "$bootstrap" | field identity.credentials.token)

ALPHA_ID=$(identity alpha-ci member ',"metadata":[{"key":"team","value":"infra"}]')
BETA_ID=$(identity Beta-deploy admin ',"hasDeleteProtection":true')
identity gamma-bare no-access '' >/dev/null
NOACCESS_ID=$(identity parity-noaccess no-access '')
call "$TS" POST "/api/v1/auth/token-auth/identities/$NOACCESS_ID" '{}' >/dev/null
NOACCESS_TOKEN=$(call "$TS" POST "/api/v1/auth/token-auth/identities/$NOACCESS_ID/tokens" '{}' | field accessToken)
call "$TS" POST "/api/v1/auth/universal-auth/identities/$ALPHA_ID" '{}' >/dev/null

PROJECT_ID=$(call "$TS" POST /api/v2/workspace '{"projectName":"Zeta project","slug":"zeta-project"}' | field project.id)
KMS_ID=$(call "$TS" POST /api/v2/workspace '{"projectName":"alpha kms","slug":"alpha-kms","type":"kms"}' | field project.id)
call "$TS" POST "/api/v2/workspace/$PROJECT_ID/identity-memberships/$ALPHA_ID" '{"role":"viewer"}' >/dev/null
call "$TS" POST "/api/v2/workspace/$KMS_ID/identity-memberships/$ALPHA_ID" '{"role":"admin"}' >/dev/null
call "$TS" POST "/api/v2/workspace/$PROJECT_ID/identity-memberships/$BETA_ID" '{"role":"member"}' >/dev/null
PROJECT_OWNED_ID=$(call "$TS" POST "/api/v1/projects/$PROJECT_ID/identities" '{"name":"project-owned"}' | field identity.id)

pg psql -U "$PG_USER" -qc "DROP DATABASE $GO_DB WITH (FORCE)" -c "CREATE DATABASE $GO_DB" >/dev/null
pg sh -c "pg_dump -U $PG_USER $TS_DB | psql -q -U $PG_USER -d $GO_DB" >/dev/null

MISSING=00000000-0000-4000-8000-000000000000
ADMIN_TOKEN=$TOKEN

for who in admin noaccess anon; do
  case $who in admin) TOKEN=$ADMIN_TOKEN ;; noaccess) TOKEN=$NOACCESS_TOKEN ;; anon) TOKEN= ;; esac
  echo "######## actor: $who" >&2
  step GET "/api/v1/identities/$ALPHA_ID"
  step GET "/api/v1/identities/$BETA_ID"
  step GET "/api/v1/identities/$MISSING"
  step GET "/api/v1/identities/not-a-uuid"
  step GET "/api/v1/identities/$PROJECT_OWNED_ID"
  step GET "/api/v1/identities?orgId=$ORG_ID"
  step GET "/api/v1/identities?orgId=$ORG_ID&limit=1&offset=1"
  step GET "/api/v1/identities"
  step POST /api/v1/identities/search '{}'
  step POST /api/v1/identities/search '{"orderBy":"role","orderDirection":"desc","limit":2}'
  step POST /api/v1/identities/search '{"search":{"name":{"$contains":"a"}},"orderBy":"name"}'
  step POST /api/v1/identities/search '{"search":{"role":{"$in":["member","admin"]}}}'
  step POST /api/v1/identities/search '{"search":{"name":"beta-deploy"}}'
  step POST /api/v1/identities/search '{"search":{"name":{"$contains":"bad;char"}}}'
  step POST /api/v1/identities/search '{"limit":500}'
  step POST /api/v1/identities/search '{"orderBy":"bogus"}'
  step POST /api/v1/identities/search '{"search":{"unknown":"x"}}'
  step GET "/api/v1/identities/$ALPHA_ID/identity-memberships"
  step GET "/api/v1/identities/$ALPHA_ID/identity-memberships?search=zeta"
  step GET "/api/v1/identities/$ALPHA_ID/identity-memberships?excludeProjectType=kms&limit=1"
  step GET "/api/v1/identities/$ALPHA_ID/identity-memberships?limit=0"
  step GET "/api/v1/identities/$MISSING/identity-memberships"
  step GET "/api/v2/organizations/$ORG_ID/identity-memberships"
  step GET "/api/v2/organizations/$ORG_ID/identity-memberships?orderDirection=desc&limit=2&offset=1&search=a"
  step GET "/api/v2/organizations/$ORG_ID/identity-memberships?orderBy=role"
  step GET "/api/v2/organizations/$ORG_ID/identity-memberships?limit=0"
  step GET "/api/v2/organizations/$MISSING/identity-memberships"
  step GET "/api/v2/organizations/not-a-uuid/identity-memberships"
  step POST /api/v2/identities/search '{}'
  step POST /api/v2/identities/search '{"scope":["organization","project"]}'
  step POST /api/v2/identities/search '{"scope":["project"],"orderBy":"lastLogin","orderDirection":"desc"}'
  step POST /api/v2/identities/search '{"scope":["project"],"search":{"role":{"$contains":"view"}}}'
  step POST /api/v2/identities/search '{"scope":["organization"],"orderBy":"role","limit":1,"offset":1}'
  step POST /api/v2/identities/search '{"scope":[]}'
  step POST /api/v2/identities/search '{"scope":["bogus"]}'
  step POST /api/v2/identities/search/count '{}'
  step POST /api/v2/identities/search/count '{"scope":["project"],"search":{"name":{"$contains":"alpha"}}}'
  step POST /api/v2/identities/search/count '{"scope":"organization"}'
done
