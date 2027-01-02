#!/usr/bin/env bash
# Boot the TS backend (:4100) and the Go backend (:4200) on fresh databases, and the shadowdiff
# proxy (:8080) in front of them. Point any client at http://127.0.0.1:8080; mismatches go to
# $OUT/diffs.jsonl and per-route counts to GET :8080/__shadow/summary.
#
# Needs: Postgres reachable via PG_ADMIN_URI (a superuser URI ending in /postgres or any db),
# Redis at REDIS_URL, backend/node_modules installed. Usage: port/shadowdiff/run.sh [outdir]
# GO_REDIS_URL (e.g. redis://127.0.0.1:6379/1) keeps the Go backend's shared caches, such as the instance
# config, apart from TS's, so a write on one backend is not read back by the other.
set -euo pipefail
ROOT=$(git -C "$(dirname "$0")" rev-parse --show-toplevel)
OUT=${1:-$ROOT/.shadow}
: "${PG_ADMIN_URI:?set PG_ADMIN_URI, a superuser connection URI}"
: "${REDIS_URL:=redis://127.0.0.1:6379}"
: "${GO_REDIS_URL:=$REDIS_URL}"
mkdir -p "$OUT"
stamp=$(date +%s)
base=${PG_ADMIN_URI%/*}
psql "$PG_ADMIN_URI" -qc "CREATE DATABASE shadow_ts_$stamp" -c "CREATE DATABASE shadow_go_$stamp"

common=(REDIS_URL="$REDIS_URL" AUTH_SECRET="$(openssl rand -base64 32)" ENCRYPTION_KEY="$(openssl rand -hex 16)"
  HOST=127.0.0.1 NODE_ENV=development OPENAPI_FULL_SPEC=true TELEMETRY_ENABLED=false DISABLE_UPDATE_CHECK=true)

(cd "$ROOT/backend" && env "${common[@]}" DB_CONNECTION_URI="$base/shadow_ts_$stamp" npm run -s migration:latest-dev >"$OUT/ts-migrate.log" 2>&1)
(cd "$ROOT/backend" && env "${common[@]}" DB_CONNECTION_URI="$base/shadow_ts_$stamp" PORT=4100 nohup npx tsx ./src/main.ts >"$OUT/ts.log" 2>&1 & echo $! >"$OUT/ts.pid")
(cd "$ROOT/backend-go" && go build -o "$OUT/infisical-go" ./cmd/infisical && go build -o "$OUT/shadowdiff" ./port/shadowdiff)
env "${common[@]}" REDIS_URL="$GO_REDIS_URL" DB_CONNECTION_URI="$base/shadow_go_$stamp" PORT=4200 INFISICAL_RUN_MODES=api nohup "$OUT/infisical-go" >"$OUT/go.log" 2>&1 & echo $! >"$OUT/go.pid"
nohup "$OUT/shadowdiff" -listen 127.0.0.1:8080 -report "$OUT/diffs.jsonl" >"$OUT/proxy.log" 2>&1 & echo $! >"$OUT/proxy.pid"

for port in 4100 4200; do
  for _ in $(seq 1 120); do curl -sf "http://127.0.0.1:$port/api/status" >/dev/null && break; sleep 2; done
done
echo "shadowdiff ready on http://127.0.0.1:8080 (logs and diffs in $OUT)"
