#!/usr/bin/env bash
# Parity run for the pam-sessions unit: drives every PAM session, recording and web-access route through the
# shadowdiff proxy so .shadow/diffs.jsonl shows where Go differs from TS.
#
# Start port/shadowdiff/run.sh first, then: port/parity/pam-sessions.sh [outdir]
#
# The Go backend has no signup or login yet, so the actors (an admin user, a machine identity with
# no PAM permissions) are created on TS and the TS database is copied into the Go database.
# Both backends share AUTH_SECRET and ENCRYPTION_KEY, so the TS tokens are valid on Go afterwards.
# Needs psql and pg_dump on PATH, and jq.
set -uo pipefail
ROOT=$(git -C "$(dirname "$0")" rev-parse --show-toplevel)
OUT=${1:-$ROOT/.shadow}
TS=http://127.0.0.1:4100
PROXY=http://127.0.0.1:8080
STATE=$OUT/pam-sessions-parity.env

# env_of ts|go NAME: the value of an environment variable of that backend. run.sh records the pid of
# the launcher, which for TS is npm, so the backend's own environment is on a descendant.
env_of() {
  local pid pids
  pids="$(cat "$OUT/$1.pid") $(pgrep -P "$(cat "$OUT/$1.pid")") $(pgrep -f 'src/main.ts')"
  for pid in $pids; do
    value=$(tr '\0' '\n' <"/proc/$pid/environ" 2>/dev/null | sed -n "s/^$2=//p" | head -1)
    [ -n "$value" ] && { echo "$value"; return; }
  done
}
db_uri() { env_of "$1" DB_CONNECTION_URI; }

ts_json() { # method path token [body]
  curl -s -X "$1" "$TS$2" -H "authorization: Bearer $3" -H 'content-type: application/json' ${4:+-d "$4"}
}

bootstrap() {
  local signup
  signup=$(curl -s -X POST "$TS/api/v1/admin/signup" -H 'content-type: application/json' \
    -d '{"email":"pam-sessions-parity@example.com","password":"Pam-Parity-Passw0rd!","firstName":"Pam","lastName":"Parity"}')
  ADMIN_TOKEN=$(jq -r '.token // empty' <<<"$signup")
  ORG_ID=$(jq -r '.organization.id // empty' <<<"$signup")
  if [ -z "$ADMIN_TOKEN" ]; then
    echo "admin signup failed (the TS instance already has an admin?): $signup" >&2
    exit 1
  fi
  ADMIN_TOKEN=$(ts_json POST /api/v3/auth/select-organization "$ADMIN_TOKEN" "{\"organizationId\":\"$ORG_ID\"}" | jq -r '.token')

  # A machine identity that is an org member with no PAM permissions, and one that is an admin.
  local identity secret
  for role in no-access admin; do
    identity=$(ts_json POST /api/v1/identities "$ADMIN_TOKEN" "{\"name\":\"pam-sessions-parity-$role\",\"organizationId\":\"$ORG_ID\",\"role\":\"$role\"}" | jq -r '.identity.id')
    ts_json POST "/api/v1/auth/universal-auth/identities/$identity" "$ADMIN_TOKEN" '{}' >/dev/null
    secret=$(ts_json POST "/api/v1/auth/universal-auth/identities/$identity/client-secrets" "$ADMIN_TOKEN" '{}' | jq -r '.clientSecret')
    local client_id
    client_id=$(ts_json GET "/api/v1/auth/universal-auth/identities/$identity" "$ADMIN_TOKEN" | jq -r '.identityUniversalAuth.clientId')
    local token
    token=$(curl -s -X POST "$TS/api/v1/auth/universal-auth/login" -H 'content-type: application/json' \
      -d "{\"clientId\":\"$client_id\",\"clientSecret\":\"$secret\"}" | jq -r '.accessToken')
    if [ "$role" = admin ]; then ADMIN_IDENTITY_TOKEN=$token; ADMIN_IDENTITY_ID=$identity; else MEMBER_TOKEN=$token; fi
  done

  # Copy the TS database into the Go database, so both know the same actors.
  local ts_db go_db
  ts_db=$(db_uri ts) go_db=$(db_uri go)
  if [ -z "$ts_db" ] || [ -z "$go_db" ] || [ "$ts_db" = "$go_db" ]; then
    echo "could not find the TS and Go databases of the running shadowdiff" >&2
    exit 1
  fi
  # One statement for every table: a TRUNCATE ... CASCADE per table takes minutes on this schema.
  psql "$go_db" -q -c "SET client_min_messages = warning" -c "DO \$\$ BEGIN EXECUTE (SELECT 'TRUNCATE ' || string_agg(format('%I.%I', schemaname, tablename), ', ') FROM pg_tables WHERE schemaname = 'public'); END \$\$;" >/dev/null
  pg_dump "$ts_db" --data-only --disable-triggers --schema=public 2>/dev/null | psql "$go_db" -q >"$OUT/pam-sessions-parity-copy.log" 2>&1

  {
    echo "ADMIN_TOKEN=$ADMIN_TOKEN"
    echo "ORG_ID=$ORG_ID"
    echo "MEMBER_TOKEN=$MEMBER_TOKEN"
    echo "ADMIN_IDENTITY_TOKEN=$ADMIN_IDENTITY_TOKEN"
    echo "ADMIN_IDENTITY_ID=$ADMIN_IDENTITY_ID"
  } >"$STATE"
}

# Re-runs reuse the actors of the first run: the proxy has already learned their values.
if [ -f "$STATE" ]; then . "$STATE"; else bootstrap; fi
RUN=$(date +%s)

# call METHOD PATH TOKEN [BODY]: sends through the proxy, prints "status body", keeps the body in $BODY.
call() {
  local auth=()
  [ -n "$3" ] && auth=(-H "authorization: Bearer $3")
  BODY=$(curl -s -w '\n%{http_code}' -X "$1" "$PROXY$2" "${auth[@]}" -H 'content-type: application/json' ${4:+-d "$4"})
  STATUS=${BODY##*$'\n'}
  BODY=${BODY%$'\n'*}
  printf '%s %-75s %s %s\n' "$1" "$2" "$STATUS" "$(head -c 160 <<<"$BODY")"
}
field() { jq -r "$1 // empty" <<<"$BODY" 2>/dev/null; }
MISSING=00000000-0000-4000-8000-000000000000


S=/api/v1/pam/sessions
A=/api/v1/pam/accounts

echo "== sessions"
call GET "$S/" ""
call GET "$S/" "$MEMBER_TOKEN"
call GET "$S/" "$ADMIN_TOKEN"
call GET "$S/" "$ADMIN_IDENTITY_TOKEN"
call GET "$S/?limit=0" "$ADMIN_TOKEN"
call GET "$S/?limit=1001" "$ADMIN_TOKEN"
call GET "$S/?status=bogus" "$ADMIN_TOKEN"
call GET "$S/$MISSING" "$ADMIN_TOKEN"
call GET "$S/$MISSING" "$MEMBER_TOKEN"
call GET "$S/not-a-uuid" "$ADMIN_TOKEN"
call GET "$S/$MISSING/credentials" "$ADMIN_TOKEN"
call POST "$S/$MISSING/end" "$ADMIN_TOKEN"
call POST "$S/$MISSING/end" "$ADMIN_IDENTITY_TOKEN"
call POST "$S/$MISSING/terminate" "$ADMIN_TOKEN"
call POST "$S/$MISSING/terminate" "$MEMBER_TOKEN"
call POST "$S/not-a-uuid/terminate" "$ADMIN_TOKEN"

echo "== recording"
call GET "$S/recording-storage-backends" ""
call GET "$S/recording-storage-backends" "$ADMIN_TOKEN"
call GET "$S/$MISSING/playback" "$ADMIN_TOKEN"
call GET "$S/$MISSING/playback" "$MEMBER_TOKEN"
call GET "$S/$MISSING/chunks/0/ciphertext" "$ADMIN_TOKEN"
call GET "$S/$MISSING/chunks/-1/ciphertext" "$ADMIN_TOKEN"
call POST "$S/$MISSING/chunks" "$ADMIN_TOKEN" '{"chunkIndex":0}'
call POST "$S/$MISSING/chunks/presigned-put" "$ADMIN_TOKEN" '{"chunkIndex":0,"ciphertextBytes":1}'

echo "== account access"
call POST "$A/access" "" '{"path":"folder/account"}'
call POST "$A/access" "$ADMIN_TOKEN" '{}'
call POST "$A/access" "$ADMIN_TOKEN" '{"path":"ab"}'
call POST "$A/access" "$ADMIN_TOKEN" '{"path":"no-slash"}'
call POST "$A/access" "$ADMIN_TOKEN" '{"path":"a/b/c"}'
call POST "$A/access" "$ADMIN_TOKEN" '{"path":"folder/account"}'
call POST "$A/access" "$MEMBER_TOKEN" '{"path":"folder/account"}'
call POST "$A/access" "$ADMIN_IDENTITY_TOKEN" '{"path":"folder/account","duration":"1h"}'
call POST "$A/access" "$ADMIN_TOKEN" '{"path":"folder/account","accessMethod":"telnet"}'
call POST "$A/access" "$ADMIN_TOKEN" '{"path":"folder/account","targetHost":"not a host"}'
call POST "$A/access" "$ADMIN_TOKEN" '{"path":"folder/account","deviceVerificationId":"nope"}'

echo "== web access"
call POST "$A/$MISSING/web-access-ticket" "" '{}'
call POST "$A/$MISSING/web-access-ticket" "$ADMIN_IDENTITY_TOKEN" '{}'
call POST "$A/$MISSING/web-access-ticket" "$ADMIN_TOKEN" '{}'
call POST "$A/$MISSING/web-access-ticket" "$MEMBER_TOKEN" '{}'
call POST "$A/not-a-uuid/web-access-ticket" "$ADMIN_TOKEN" '{}'
call GET "$A/$MISSING/web-access" ""
call GET "$A/$MISSING/web-access?ticket=abc" ""

echo
echo "diffs for pam-sessions routes:"
curl -s "$PROXY/__shadow/summary" | jq -c '.' 2>/dev/null | head -c 3000
echo
