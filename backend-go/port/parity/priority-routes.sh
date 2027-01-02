#!/usr/bin/env bash
# Parity run for the routes the frontend calls on every page load: project favorites, org group
# memberships, identity search and org identity memberships. Start port/shadowdiff/run.sh first; the
# seed is written on the TS backend and its database copied over the Go one. Each run needs a fresh run.sh.
#
# Usage: PG_CONTAINER=<postgres container> port/parity/priority-routes.sh
set -euo pipefail
TS=${TS:-http://127.0.0.1:4100}
PROXY=${PROXY:-http://127.0.0.1:8080}
PG_CONTAINER=${PG_CONTAINER:-shadow-pg}
PG_USER=${PG_USER:-postgres}
UA='user-agent: Mozilla/5.0 parity'

pg() { docker exec -i "$PG_CONTAINER" "$@"; }
db_like() { pg psql -U "$PG_USER" -Atc "SELECT datname FROM pg_database WHERE datname LIKE '$1' ORDER BY datname DESC LIMIT 1"; }
field() { python3 -c "import json,sys; d=json.load(sys.stdin)
for k in sys.argv[1].split('.'): d=d[k]
print(d)" "$1"; }
call() { # call <base> <method> <path> [json body] ; uses $TOKEN when set
  local base=$1 method=$2 path=$3 body=${4-}
  local args=(-s -X "$method" "$base$path" -H 'content-type: application/json' -H "$UA")
  [ -n "${TOKEN-}" ] && args+=(-H "authorization: Bearer $TOKEN")
  [ -n "$body" ] && args+=(-d "$body")
  curl "${args[@]}"
}
step() { echo "== $1 $2" >&2; call "$PROXY" "$@" | head -c 300; echo >&2; }

TS_DB=$(db_like 'shadow_ts_%')
GO_DB=$(db_like 'shadow_go_%')

EMAIL=parity@example.com
PASSWORD=$(openssl rand -hex 16)
TOKEN= bootstrap=$(call "$TS" POST /api/v1/admin/bootstrap "{\"email\":\"$EMAIL\",\"password\":\"$PASSWORD\",\"organization\":\"Parity Org\"}")
ORG_ID=$(echo "$bootstrap" | field organization.id)
TOKEN=$(echo "$bootstrap" | field identity.credentials.token)
IDENTITY_TOKEN=$TOKEN

NOACCESS_ID=$(call "$TS" POST /api/v1/identities "{\"name\":\"parity-noaccess\",\"organizationId\":\"$ORG_ID\",\"role\":\"no-access\"}" | field identity.id)
call "$TS" POST "/api/v1/auth/token-auth/identities/$NOACCESS_ID" '{}' >/dev/null
NOACCESS_TOKEN=$(call "$TS" POST "/api/v1/auth/token-auth/identities/$NOACCESS_ID/tokens" '{}' | field accessToken)
ALPHA_ID=$(call "$TS" POST /api/v1/identities "{\"name\":\"alpha-ci\",\"organizationId\":\"$ORG_ID\",\"role\":\"member\"}" | field identity.id)

PROJECT_ID=$(call "$TS" POST /api/v2/workspace '{"projectName":"Zeta project","slug":"zeta-project"}' | field project.id)
PROJECT2_ID=$(call "$TS" POST /api/v2/workspace '{"projectName":"Alpha project","slug":"alpha-project"}' | field project.id)

# Groups need an enterprise plan through the API, so they are written directly.
pg psql -U "$PG_USER" -d "$TS_DB" -qv ON_ERROR_STOP=1 -v org="$ORG_ID" >/dev/null <<'SQL'
WITH g AS (
  INSERT INTO groups ("orgId", name, slug) VALUES
    (:'org', 'Alpha Team', 'alpha-team'), (:'org', 'beta team', 'beta-team'), (:'org', 'Gamma', 'gamma')
  RETURNING id, slug
), m AS (
  INSERT INTO memberships (scope, "actorGroupId", "scopeOrgId", "isActive")
  SELECT 'organization', id, :'org', true FROM g RETURNING id, "actorGroupId"
)
INSERT INTO membership_roles ("membershipId", role)
SELECT m.id, CASE g.slug WHEN 'alpha-team' THEN 'admin' WHEN 'beta-team' THEN 'member' ELSE 'no-access' END
FROM m JOIN g ON g.id = m."actorGroupId";
SQL
GROUP_ID=$(pg psql -U "$PG_USER" -d "$TS_DB" -Atc "SELECT id FROM groups WHERE slug='alpha-team'")

TOKEN=
login=$(call "$TS" POST /api/v3/auth/login "{\"email\":\"$EMAIL\",\"password\":\"$PASSWORD\"}")
TOKEN=$(echo "$login" | python3 -c "import json,sys; d=json.load(sys.stdin); print(d.get('accessToken') or d.get('token'))")
USER_TOKEN=$(call "$TS" POST /api/v3/auth/select-organization "{\"organizationId\":\"$ORG_ID\"}" | field token)

pg psql -U "$PG_USER" -qc "DROP DATABASE $GO_DB WITH (FORCE)" -c "CREATE DATABASE $GO_DB" >/dev/null
pg sh -c "pg_dump -U $PG_USER $TS_DB | psql -q -U $PG_USER -d $GO_DB" >/dev/null

MISSING=00000000-0000-4000-8000-000000000000

for who in user identity noaccess anon; do
  case $who in user) TOKEN=$USER_TOKEN ;; identity) TOKEN=$IDENTITY_TOKEN ;; noaccess) TOKEN=$NOACCESS_TOKEN ;; anon) TOKEN= ;; esac
  echo "######## actor: $who" >&2
  step GET "/api/v1/user/me/project-favorites?orgId=$ORG_ID"
  step GET "/api/v1/user/me/project-favorites"
  step GET "/api/v1/user/me/project-favorites?orgId=$MISSING"
  step PUT /api/v1/user/me/project-favorites "{\"orgId\":\"$ORG_ID\",\"projectFavorites\":[\"$PROJECT_ID\",\"$PROJECT2_ID\"]}"
  step GET "/api/v1/user/me/project-favorites?orgId=$ORG_ID"
  step PUT /api/v1/user/me/project-favorites "{\"orgId\":\"$ORG_ID\",\"projectFavorites\":[\"$MISSING\"]}"
  step PUT /api/v1/user/me/project-favorites "{\"orgId\":\"$ORG_ID\"}"
  step PUT /api/v1/user/me/project-favorites "{\"orgId\":\"$MISSING\",\"projectFavorites\":[]}"
  step PUT /api/v1/user/me/project-favorites "{\"orgId\":\"$ORG_ID\",\"projectFavorites\":[\"$PROJECT2_ID\"]}"

  step GET /api/v1/organizations/memberships/groups
  step GET "/api/v1/organizations/memberships/groups?limit=1&offset=1"
  step GET "/api/v1/organizations/memberships/groups?orderBy=role&orderDirection=desc"
  step GET "/api/v1/organizations/memberships/groups?orderBy=slug"
  step GET "/api/v1/organizations/memberships/groups?search=TEAM"
  step GET "/api/v1/organizations/memberships/groups?search=%25"
  step GET "/api/v1/organizations/memberships/groups?roles=admin&roles=no-access"
  step GET "/api/v1/organizations/memberships/groups?roles=member"
  step GET "/api/v1/organizations/memberships/groups?limit=0"
  step GET "/api/v1/organizations/memberships/groups?limit=101"
  step GET "/api/v1/organizations/memberships/groups?offset=-1"
  step GET "/api/v1/organizations/memberships/groups?orderBy=created"
  step GET "/api/v1/organizations/memberships/groups/$GROUP_ID"
  step GET "/api/v1/organizations/memberships/groups/$MISSING"
  step GET "/api/v1/organizations/memberships/groups/not-a-uuid"

  step POST /api/v2/identities/search '{}'
  step POST /api/v2/identities/search '{"search":{"name":{"$contains":"alpha"}},"limit":1}'
  step POST /api/v2/identities/search '{"limit":0}'
  step POST /api/v2/identities/search/count '{}'
  step POST /api/v2/identities/search/count '{"search":{"role":{"$in":["member"]}}}'
  step POST /api/v2/identities/search/count '{"search":"bad"}'
  step GET "/api/v1/identities/$ALPHA_ID"
  step GET "/api/v1/identities/$MISSING"
  step GET "/api/v1/identities/not-a-uuid"
  step GET "/api/v2/organizations/$ORG_ID/identity-memberships"
  step GET "/api/v2/organizations/$ORG_ID/identity-memberships?limit=1&orderBy=role"
  step GET "/api/v2/organizations/$ORG_ID/identity-memberships?limit=20001"
  step GET "/api/v2/organizations/$MISSING/identity-memberships"
done
