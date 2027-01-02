#!/usr/bin/env bash
# Parity run for the secret-sync-providers unit (destinations github..zabbix). Start
# port/shadowdiff/run.sh first; the bootstrap works once per instance, so each run needs a fresh one.
#
# The Go backend does not serve instance bootstrap or login yet, so the admin, org and project are
# seeded on the TS backend and its database is copied over the Go one (both share AUTH_SECRET and
# ENCRYPTION_KEY). Every route of every owned destination is then sent through the proxy without a
# token, with the admin's token and an empty body, and with a body naming a missing connection.
#
# Usage: PG_CONTAINER=<postgres container> port/parity/secret-sync-providers.sh
set -euo pipefail
TS=${TS:-http://127.0.0.1:4100}
PROXY=${PROXY:-http://127.0.0.1:8080}
PG_CONTAINER=${PG_CONTAINER:-shadow-pg}
PG_USER=${PG_USER:-postgres}
MISSING=00000000-0000-4000-8000-000000000001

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
send() { echo "== $*" >&2; call "$PROXY" "$@" >/dev/null; }

TS_DB=$(db_like 'shadow_ts_%')
GO_DB=$(db_like 'shadow_go_%')
PASSWORD=$(openssl rand -hex 16)

TOKEN= bootstrap=$(call "$TS" POST /api/v1/admin/bootstrap "{\"email\":\"parity@example.com\",\"password\":\"$PASSWORD\",\"organization\":\"Parity Org\"}")
ORG_ID=$(echo "$bootstrap" | field organization.id)
TOKEN=$(call "$TS" POST /api/v3/auth/login "{\"email\":\"parity@example.com\",\"password\":\"$PASSWORD\"}" | field accessToken)
TOKEN=$(call "$TS" POST /api/v3/auth/select-organization "{\"organizationId\":\"$ORG_ID\"}" | field token)
ADMIN_TOKEN=$TOKEN
PROJECT_ID=$(call "$TS" POST /api/v2/workspace '{"projectName":"parity-project","slug":"parity-project"}' | field project.id)

pg psql -U "$PG_USER" -qc "DROP DATABASE $GO_DB WITH (FORCE)" -c "CREATE DATABASE $GO_DB" >/dev/null
pg sh -c "pg_dump -U $PG_USER $TS_DB | psql -q -U $PG_USER -d $GO_DB" >/dev/null

routes=$(curl -fsS "$TS/api/docs/json" | python3 -c '
import json, re, sys
for path, operations in json.load(sys.stdin)["paths"].items():
    match = re.match(r"/api/v1/secret-syncs/([^/{]+)", path)
    if not match or match[1] < "github" or match[1] == "options":
        continue
    for method in operations:
        if method in {"get", "post", "patch", "delete"}:
            print(method.upper(), path, match[1])
')

create_body() {
  printf '{"name":"parity-%s","projectId":"%s","connectionId":"%s","environment":"dev","secretPath":"/","syncOptions":{"initialSyncBehavior":"overwrite-destination"},"destinationConfig":{}}' \
    "$1" "$PROJECT_ID" "$MISSING"
}

while read -r method path destination; do
  concrete=${path//\{syncName\}/missing-sync}
  concrete=$(sed -E "s/\{[^}]+\}/$MISSING/g" <<<"$concrete")
  query=""
  [[ $method == GET ]] && query="?projectId=$PROJECT_ID"
  TOKEN= send "$method" "$concrete$query"
  TOKEN=$ADMIN_TOKEN send "$method" "$concrete$query" '{}'
  if [[ $method == POST && $path == "/api/v1/secret-syncs/$destination" ]]; then
    TOKEN=$ADMIN_TOKEN send POST "$concrete" "$(create_body "$destination")"
  fi
  if [[ $method == GET && $path == "/api/v1/secret-syncs/$destination" ]]; then
    TOKEN=$ADMIN_TOKEN send GET "$concrete?projectId=$MISSING"
  fi
done <<<"$routes"

TOKEN=$ADMIN_TOKEN send GET /api/v1/secret-syncs/options
TOKEN=$ADMIN_TOKEN send GET "/api/v1/secret-syncs?projectId=$PROJECT_ID"
curl -fsS "$PROXY/__shadow/summary"
