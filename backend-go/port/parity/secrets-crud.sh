#!/usr/bin/env bash
# Parity run for the secrets-crud unit. Start port/shadowdiff/run.sh first; each run needs a fresh run.sh
# because the instance bootstrap works once.
#
# The seed (bootstrap, identities, project, one secret) is written on the TS backend and its database is
# copied over the Go one, so both sides share IDs. Rows created through the proxy get different IDs on
# each side, so reads by ID use the seeded secret.
#
# Usage: PG_CONTAINER=<postgres container> port/parity/secrets-crud.sh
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
call() {
  local base=$1 method=$2 path=$3 body=${4-}
  local args=(-s -X "$method" "$base$path" -H 'content-type: application/json')
  [ -n "${TOKEN-}" ] && args+=(-H "authorization: Bearer $TOKEN")
  [ -n "$body" ] && args+=(-d "$body")
  curl "${args[@]}"
}
step() { echo "$1 $2" >&2; call "$PROXY" "$@" >/dev/null; }

TS_DB=$(db_like 'shadow_ts_%')
GO_DB=$(db_like 'shadow_go_%')

TOKEN= bootstrap=$(call "$TS" POST /api/v1/admin/bootstrap "{\"email\":\"parity@example.com\",\"password\":\"$(openssl rand -hex 16)\",\"organization\":\"Parity Org\"}")
TOKEN=$(echo "$bootstrap" | field identity.credentials.token)
ORG_ID=$(echo "$bootstrap" | field organization.id)
PROJECT_ID=$(call "$TS" POST /api/v1/projects '{"projectName":"parity-secrets","type":"secret-manager"}' | field project.id)
SEED_ID=$(call "$TS" POST /api/v4/secrets/SEED "{\"projectId\":\"$PROJECT_ID\",\"environment\":\"dev\",\"secretValue\":\"seed\"}" | field secret.id)
ADMIN_TOKEN=$TOKEN
BARE_ID=$(call "$TS" POST /api/v1/identities "{\"name\":\"parity-bare\",\"organizationId\":\"$ORG_ID\",\"role\":\"member\"}" | field identity.id)
call "$TS" POST "/api/v1/auth/token-auth/identities/$BARE_ID" '{"accessTokenTrustedIps":[{"ipAddress":"0.0.0.0/0"},{"ipAddress":"::/0"}]}' >/dev/null
BARE_TOKEN=$(call "$TS" POST "/api/v1/auth/token-auth/identities/$BARE_ID/tokens" '{}' | field accessToken)

pg psql -U "$PG_USER" -qc "DROP DATABASE $GO_DB WITH (FORCE)" -c "CREATE DATABASE $GO_DB" >/dev/null
pg sh -c "pg_dump -U $PG_USER $TS_DB | psql -q -U $PG_USER -d $GO_DB" >/dev/null

# The Go backend keeps the root KMS key it read at boot, so restart it on the copied database.
GO_PID_FILE=${GO_PID_FILE:-$(git rev-parse --show-toplevel)/.shadow/go.pid}
go_pid=$(cat "$GO_PID_FILE")
go_bin=$(readlink "/proc/$go_pid/exe")
mapfile -d '' go_env <"/proc/$go_pid/environ"
kill "$go_pid"; while kill -0 "$go_pid" 2>/dev/null; do sleep 0.2; done
env -i "${go_env[@]}" nohup "$go_bin" >>"$(dirname "$GO_PID_FILE")/go.log" 2>&1 & echo $! >"$GO_PID_FILE"
for _ in $(seq 1 60); do curl -sf http://127.0.0.1:4200/api/status >/dev/null && break; sleep 1; done

P=$PROJECT_ID
v4=/api/v4/secrets
v3=/api/v3/secrets/raw
q="projectId=$P&environment=dev"
q3="workspaceId=$P&environment=dev"

exercise_rejections() {
  step GET "$v4?$q"
  step GET "$v4/SEED?$q"
  step GET "$v4/id/$SEED_ID"
  step POST "$v4/X" "{\"projectId\":\"$P\",\"environment\":\"dev\",\"secretValue\":\"x\"}"
  step PATCH "$v4/SEED" "{\"projectId\":\"$P\",\"environment\":\"dev\",\"secretValue\":\"x\"}"
  step DELETE "$v4/SEED" "{\"projectId\":\"$P\",\"environment\":\"dev\"}"
  step POST "$v4/batch" "{\"projectId\":\"$P\",\"environment\":\"dev\",\"secrets\":[{\"secretKey\":\"X\",\"secretValue\":\"x\"}]}"
  step DELETE "$v4/batch" "{\"projectId\":\"$P\",\"environment\":\"dev\",\"secrets\":[{\"secretKey\":\"SEED\"}]}"
  step GET "$v3?$q3"
}

TOKEN= exercise_rejections
TOKEN=$BARE_TOKEN exercise_rejections
TOKEN=$ADMIN_TOKEN

step GET "$v4?$q"
step GET "$v4/SEED?$q"
step GET "$v4/SEED?$q&viewSecretValue=false"
step GET "$v4/id/$SEED_ID"
step GET "$v4/id/$SEED_ID?viewSecretValue=false"
step GET "$v4/id/00000000-0000-4000-8000-000000000000"
step GET "$v4/MISSING?$q"
step GET "$v4?projectId=$P&environment=nope"
step POST "$v4/A" "{\"projectId\":\"$P\",\"environment\":\"dev\",\"secretValue\":\"a\",\"secretComment\":\"c\"}"
step POST "$v4/A" "{\"projectId\":\"$P\",\"environment\":\"dev\",\"secretValue\":\"a\"}"
step POST "$v4/B" "{\"projectId\":\"$P\",\"environment\":\"dev\"}"
step POST "$v4/C" "{\"projectId\":\"$P\",\"environment\":\"dev\",\"secretValue\":\"c\",\"secretPath\":\"/missing\"}"
step GET "$v4/A?$q"
step PATCH "$v4/A" "{\"projectId\":\"$P\",\"environment\":\"dev\",\"secretValue\":\"a2\",\"secretComment\":\"\"}"
step PATCH "$v4/MISSING" "{\"projectId\":\"$P\",\"environment\":\"dev\",\"secretValue\":\"x\"}"
step GET "$v4/A?$q"
step POST "$v4/batch" "{\"projectId\":\"$P\",\"environment\":\"dev\",\"secrets\":[{\"secretKey\":\"B1\",\"secretValue\":\"b\"},{\"secretKey\":\"B2\",\"secretValue\":\"\"}]}"
step POST "$v4/batch" "{\"projectId\":\"$P\",\"environment\":\"dev\",\"secrets\":[{\"secretKey\":\"A\",\"secretValue\":\"b\"}]}"
step POST "$v4/batch" "{\"projectId\":\"$P\",\"environment\":\"dev\",\"secrets\":[]}"
step PATCH "$v4/batch" "{\"projectId\":\"$P\",\"environment\":\"dev\",\"secrets\":[{\"secretKey\":\"B1\",\"secretValue\":\"b2\"}]}"
step PATCH "$v4/batch" "{\"projectId\":\"$P\",\"environment\":\"dev\",\"mode\":\"upsert\",\"secrets\":[{\"secretKey\":\"B3\",\"secretValue\":\"b3\"}]}"
step PATCH "$v4/batch" "{\"projectId\":\"$P\",\"environment\":\"dev\",\"secrets\":[{\"secretKey\":\"NOPE\",\"secretValue\":\"x\"}]}"
step GET "$v4?$q"
step DELETE "$v4/batch" "{\"projectId\":\"$P\",\"environment\":\"dev\",\"secrets\":[{\"secretKey\":\"B1\"},{\"secretKey\":\"NOPE\"}]}"
step DELETE "$v4/batch" "{\"projectId\":\"$P\",\"environment\":\"dev\",\"secrets\":[{\"secretKey\":\"B1\"},{\"secretKey\":\"B1\"}]}"
step DELETE "$v4/batch" "{\"projectId\":\"$P\",\"environment\":\"dev\",\"secrets\":[{\"secretKey\":\"B2\"},{\"secretKey\":\"B1\"}]}"
step DELETE "$v4/A" "{\"projectId\":\"$P\",\"environment\":\"dev\"}"
step DELETE "$v4/A" "{\"projectId\":\"$P\",\"environment\":\"dev\"}"
step GET "$v4?$q"

step GET "$v3?$q3"
step GET "$v3/SEED?$q3"
step GET "$v3/id/$SEED_ID"
step POST "$v3/E" "{\"workspaceId\":\"$P\",\"environment\":\"dev\",\"secretValue\":\"e\"}"
step PATCH "$v3/E" "{\"workspaceId\":\"$P\",\"environment\":\"dev\",\"secretValue\":\"e2\"}"
step GET "$v3/E?$q3"
step DELETE "$v3/E" "{\"workspaceId\":\"$P\",\"environment\":\"dev\"}"
step POST /api/v3/secrets/batch/raw "{\"workspaceId\":\"$P\",\"environment\":\"dev\",\"secrets\":[{\"secretKey\":\"F\",\"secretValue\":\"f\"}]}"
step PATCH /api/v3/secrets/batch/raw "{\"workspaceId\":\"$P\",\"environment\":\"dev\",\"secrets\":[{\"secretKey\":\"F\",\"secretValue\":\"f2\"}]}"
step DELETE /api/v3/secrets/batch/raw "{\"workspaceId\":\"$P\",\"environment\":\"dev\",\"secrets\":[{\"secretKey\":\"F\"}]}"
step GET "$v3?$q3"
