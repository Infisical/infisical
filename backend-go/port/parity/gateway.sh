#!/usr/bin/env bash
# Parity run for the gateway unit: drives every gateway, gateway pool, relay and proxied-service route through the
# shadowdiff proxy so .shadow/diffs.jsonl shows where Go differs from TS.
#
# Start port/shadowdiff/run.sh first, then: port/parity/gateway.sh [outdir]
#
# The Go backend has no signup or login yet, so the actors (an admin user, a machine identity with
# no gateway permissions) are created on TS and the TS database is copied into the Go database.
# Both backends share AUTH_SECRET and ENCRYPTION_KEY, so the TS tokens are valid on Go afterwards.
# Needs psql and pg_dump on PATH, and jq.
set -uo pipefail
ROOT=$(git -C "$(dirname "$0")" rev-parse --show-toplevel)
OUT=${1:-$ROOT/.shadow}
TS=http://127.0.0.1:4100
PROXY=http://127.0.0.1:8080
STATE=$OUT/gateway-parity.env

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
    -d '{"email":"gateway-parity@example.com","password":"Gateway-Parity-Passw0rd!","firstName":"Gateway","lastName":"Parity"}')
  ADMIN_TOKEN=$(jq -r '.token // empty' <<<"$signup")
  ORG_ID=$(jq -r '.organization.id // empty' <<<"$signup")
  if [ -z "$ADMIN_TOKEN" ]; then
    echo "admin signup failed (the TS instance already has an admin?): $signup" >&2
    exit 1
  fi
  ADMIN_TOKEN=$(ts_json POST /api/v3/auth/select-organization "$ADMIN_TOKEN" "{\"organizationId\":\"$ORG_ID\"}" | jq -r '.token')

  # A machine identity that is an org member with no gateway permissions, and one that is an admin.
  local identity secret
  for role in no-access admin; do
    identity=$(ts_json POST /api/v1/identities "$ADMIN_TOKEN" "{\"name\":\"gateway-parity-$role\",\"organizationId\":\"$ORG_ID\",\"role\":\"$role\"}" | jq -r '.identity.id')
    ts_json POST "/api/v1/auth/universal-auth/identities/$identity" "$ADMIN_TOKEN" '{}' >/dev/null
    secret=$(ts_json POST "/api/v1/auth/universal-auth/identities/$identity/client-secrets" "$ADMIN_TOKEN" '{}' | jq -r '.clientSecret')
    local client_id
    client_id=$(ts_json GET "/api/v1/auth/universal-auth/identities/$identity" "$ADMIN_TOKEN" | jq -r '.identityUniversalAuth.clientId')
    local token
    token=$(curl -s -X POST "$TS/api/v1/auth/universal-auth/login" -H 'content-type: application/json' \
      -d "{\"clientId\":\"$client_id\",\"clientSecret\":\"$secret\"}" | jq -r '.accessToken')
    if [ "$role" = admin ]; then ADMIN_IDENTITY_TOKEN=$token; ADMIN_IDENTITY_ID=$identity; else MEMBER_TOKEN=$token; fi
  done

  # A project for the proxied-service routes; its dev environment has a root folder.
  PROJECT_ID=$(ts_json POST /api/v1/projects "$ADMIN_TOKEN" "{\"projectName\":\"gateway-parity\",\"type\":\"secret-manager\"}" | jq -r '.project.id')

  # Copy the TS database into the Go database, so both know the same actors.
  local ts_db go_db
  ts_db=$(db_uri ts) go_db=$(db_uri go)
  if [ -z "$ts_db" ] || [ -z "$go_db" ] || [ "$ts_db" = "$go_db" ]; then
    echo "could not find the TS and Go databases of the running shadowdiff" >&2
    exit 1
  fi
  # One statement for every table: a TRUNCATE ... CASCADE per table takes minutes on this schema.
  psql "$go_db" -q -c "SET client_min_messages = warning" -c "DO \$\$ BEGIN EXECUTE (SELECT 'TRUNCATE ' || string_agg(format('%I.%I', schemaname, tablename), ', ') FROM pg_tables WHERE schemaname = 'public'); END \$\$;" >/dev/null
  pg_dump "$ts_db" --data-only --disable-triggers --schema=public 2>/dev/null | psql "$go_db" -q >"$OUT/gateway-parity-copy.log" 2>&1

  RELAY_AUTH_SECRET=$(env_of ts RELAY_AUTH_SECRET)
  {
    echo "ADMIN_TOKEN=$ADMIN_TOKEN"
    echo "ORG_ID=$ORG_ID"
    echo "MEMBER_TOKEN=$MEMBER_TOKEN"
    echo "ADMIN_IDENTITY_TOKEN=$ADMIN_IDENTITY_TOKEN"
    echo "ADMIN_IDENTITY_ID=$ADMIN_IDENTITY_ID"
    echo "RELAY_AUTH_SECRET=$RELAY_AUTH_SECRET"
    echo "PROJECT_ID=$PROJECT_ID"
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

echo "== gateway pools"
call GET /api/v1/gateway-pools ""
call GET /api/v1/gateway-pools "$MEMBER_TOKEN"
call GET /api/v1/gateway-pools "$ADMIN_TOKEN"
call POST /api/v1/gateway-pools "$ADMIN_TOKEN" '{}'
call POST /api/v1/gateway-pools "$ADMIN_TOKEN" '{"name":"Not A Slug"}'
call POST /api/v1/gateway-pools "$MEMBER_TOKEN" "{\"name\":\"pool-$RUN\"}"
call POST /api/v1/gateway-pools "$ADMIN_TOKEN" "{\"name\":\"pool-$RUN\"}"
POOL_ID=$(field .id)
call POST /api/v1/gateway-pools "$ADMIN_TOKEN" "{\"name\":\"pool-$RUN\"}"
call GET "/api/v1/gateway-pools/${POOL_ID:-$MISSING}" "$ADMIN_TOKEN"
call GET "/api/v1/gateway-pools/$MISSING" "$ADMIN_TOKEN"
call GET /api/v1/gateway-pools/not-a-uuid "$ADMIN_TOKEN"
call PATCH "/api/v1/gateway-pools/${POOL_ID:-$MISSING}" "$ADMIN_TOKEN" "{\"name\":\"pool-$RUN-renamed\"}"
call PATCH "/api/v1/gateway-pools/$MISSING" "$ADMIN_TOKEN" '{"name":"other"}'
call GET "/api/v1/gateway-pools/${POOL_ID:-$MISSING}/resources" "$ADMIN_TOKEN"
call GET "/api/v1/gateway-pools/$MISSING/resources" "$ADMIN_TOKEN"
call POST "/api/v1/gateway-pools/${POOL_ID:-$MISSING}/memberships" "$ADMIN_TOKEN" "{\"gatewayId\":\"$MISSING\"}"
call POST "/api/v1/gateway-pools/${POOL_ID:-$MISSING}/memberships" "$ADMIN_TOKEN" '{}'
call DELETE "/api/v1/gateway-pools/${POOL_ID:-$MISSING}/memberships/$MISSING" "$ADMIN_TOKEN"
call GET /api/v1/gateway-pools "$ADMIN_TOKEN"

echo "== gateways v3"
call POST /api/v3/gateways "" '{"name":"gw"}'
call POST /api/v3/gateways "$ADMIN_TOKEN" '{}'
call POST /api/v3/gateways "$MEMBER_TOKEN" "{\"name\":\"gw-$RUN\"}"
call POST /api/v3/gateways "$ADMIN_TOKEN" "{\"name\":\"gw-$RUN\"}"
GATEWAY_ID=$(field .id)
call POST /api/v3/gateways "$ADMIN_TOKEN" "{\"name\":\"gw-$RUN\"}"
call POST /api/v3/gateways "$ADMIN_TOKEN" "{\"name\":\"gw-$RUN-aws\",\"authMethod\":{\"method\":\"aws\",\"stsEndpoint\":\"https://sts.amazonaws.com/\",\"allowedPrincipalArns\":\"arn:aws:iam::123456789012:role/gateway\",\"allowedAccountIds\":\"\"}}"
AWS_GATEWAY_ID=$(field .id)
call GET "/api/v3/gateways/${GATEWAY_ID:-$MISSING}" "$ADMIN_TOKEN"
call GET "/api/v3/gateways/${AWS_GATEWAY_ID:-$MISSING}" "$ADMIN_TOKEN"
call GET "/api/v3/gateways/${GATEWAY_ID:-$MISSING}" "$MEMBER_TOKEN"
call GET "/api/v3/gateways/$MISSING" "$ADMIN_TOKEN"
call GET /api/v3/gateways/not-a-uuid "$ADMIN_TOKEN"
call PATCH "/api/v3/gateways/${GATEWAY_ID:-$MISSING}" "$ADMIN_TOKEN" "{\"name\":\"gw-$RUN-renamed\"}"
call PATCH "/api/v3/gateways/${GATEWAY_ID:-$MISSING}" "$ADMIN_TOKEN" '{"name":"Not A Slug"}'
call PATCH "/api/v3/gateways/${GATEWAY_ID:-$MISSING}" "$MEMBER_TOKEN" '{"name":"other"}'
call PATCH "/api/v3/gateways/$MISSING" "$ADMIN_TOKEN" '{"name":"other"}'
call PATCH "/api/v3/gateways/${GATEWAY_ID:-$MISSING}" "$ADMIN_TOKEN" '{"authMethod":{"method":"aws","stsEndpoint":"https://sts.amazonaws.com/","allowedPrincipalArns":"","allowedAccountIds":"123456789012"}}'
call PATCH "/api/v3/gateways/${GATEWAY_ID:-$MISSING}" "$ADMIN_TOKEN" '{"authMethod":{"method":"token"}}'
call POST "/api/v3/gateways/${GATEWAY_ID:-$MISSING}/token-auth/generate-enrollment-token" "$MEMBER_TOKEN"
call POST "/api/v3/gateways/$MISSING/token-auth/generate-enrollment-token" "$ADMIN_TOKEN"
call POST "/api/v3/gateways/${AWS_GATEWAY_ID:-$MISSING}/token-auth/generate-enrollment-token" "$ADMIN_TOKEN"
call POST "/api/v3/gateways/${GATEWAY_ID:-$MISSING}/token-auth/generate-enrollment-token" "$ADMIN_TOKEN"
ENROLL_TOKEN=$(field .token)
call POST /api/v3/gateways/login "" '{}'
call POST /api/v3/gateways/login "" '{"method":"token","token":"not-a-token"}'
call POST /api/v3/gateways/login "" "{\"method\":\"aws\",\"gatewayId\":\"$MISSING\",\"iamHttpRequestMethod\":\"POST\",\"iamRequestBody\":\"QWN0aW9uPUdldENhbGxlcklkZW50aXR5\",\"iamRequestHeaders\":\"e30=\"}"
call POST /api/v3/gateways/login "" "{\"method\":\"aws\",\"gatewayId\":\"${GATEWAY_ID:-$MISSING}\",\"iamHttpRequestMethod\":\"POST\",\"iamRequestBody\":\"QWN0aW9uPUdldENhbGxlcklkZW50aXR5\",\"iamRequestHeaders\":\"e30=\"}"
call POST /api/v3/gateways/login "" "{\"method\":\"gcp\",\"gatewayId\":\"${GATEWAY_ID:-$MISSING}\",\"jwt\":\"not-a-jwt\"}"
call POST /api/v3/gateways/login "" "{\"method\":\"token\",\"token\":\"${ENROLL_TOKEN:-missing}\"}"
GATEWAY_TOKEN=$(field .accessToken)
call POST /api/v3/gateways/login "" "{\"method\":\"token\",\"token\":\"${ENROLL_TOKEN:-missing}\"}"
call POST /api/v3/gateways/token-auth/enroll "" '{"token":"not-a-token"}'
call POST /api/v3/gateways/token-auth/enroll "" '{}'
call POST /api/v3/gateways/connect "" '{}'
call POST /api/v3/gateways/connect "$ADMIN_TOKEN" '{}'
call POST /api/v3/gateways/connect "${GATEWAY_TOKEN:-none}" '{}'
call POST /api/v3/gateways/connect "${GATEWAY_TOKEN:-none}" '{"relayName":"missing-relay"}'
call GET "/api/v3/gateways/${GATEWAY_ID:-$MISSING}" "$ADMIN_TOKEN"

echo "== gateways v2"
call GET /api/v2/gateways ""
call GET /api/v2/gateways "$MEMBER_TOKEN"
call GET /api/v2/gateways "$ADMIN_TOKEN"
call GET "/api/v2/gateways/${GATEWAY_ID:-$MISSING}/resources" "$ADMIN_TOKEN"
call GET "/api/v2/gateways/$MISSING/resources" "$ADMIN_TOKEN"
call GET "/api/v2/gateways/${GATEWAY_ID:-$MISSING}/resources" "$MEMBER_TOKEN"
call POST /api/v2/gateways "" '{"name":"gw"}'
call POST /api/v2/gateways "$ADMIN_TOKEN" '{"name":"gw"}'
call POST /api/v2/gateways "$ADMIN_IDENTITY_TOKEN" '{}'
call POST /api/v2/gateways "$MEMBER_TOKEN" "{\"name\":\"legacy-gw-$RUN\"}"
call POST /api/v2/gateways "$ADMIN_IDENTITY_TOKEN" "{\"name\":\"legacy-gw-$RUN\",\"relayName\":\"missing-relay\"}"
call POST /api/v2/gateways/heartbeat ""
call POST /api/v2/gateways/heartbeat "$ADMIN_TOKEN"
call POST /api/v2/gateways/heartbeat "$ADMIN_IDENTITY_TOKEN"
call POST /api/v2/gateways/heartbeat "${GATEWAY_TOKEN:-none}"
call POST /api/v2/gateways/metrics "" '{}'
call POST /api/v2/gateways/metrics "${GATEWAY_TOKEN:-none}" '{}'
call POST /api/v2/gateways/metrics "${GATEWAY_TOKEN:-none}" '{"metrics":{}}'
call GET /api/v2/gateways/pam-session-key ""
call GET /api/v2/gateways/pam-session-key "$ADMIN_IDENTITY_TOKEN"
call GET /api/v2/gateways/pam-session-key "${GATEWAY_TOKEN:-none}"
call POST "/api/v2/gateways/${GATEWAY_ID:-$MISSING}/heartbeat" "$MEMBER_TOKEN"
call POST "/api/v2/gateways/${GATEWAY_ID:-$MISSING}/heartbeat" "$ADMIN_TOKEN"
call POST "/api/v2/gateways/$MISSING/heartbeat" "$ADMIN_TOKEN"
if [ -n "${POOL_ID:-}" ] && [ -n "${GATEWAY_ID:-}" ]; then
  call POST "/api/v1/gateway-pools/$POOL_ID/memberships" "$ADMIN_TOKEN" "{\"gatewayId\":\"$GATEWAY_ID\"}"
  call POST "/api/v1/gateway-pools/$POOL_ID/memberships" "$ADMIN_TOKEN" "{\"gatewayId\":\"$GATEWAY_ID\"}"
  call GET "/api/v1/gateway-pools/$POOL_ID" "$ADMIN_TOKEN"
  call GET /api/v2/gateways "$ADMIN_TOKEN"
  call DELETE "/api/v1/gateway-pools/$POOL_ID/memberships/$GATEWAY_ID" "$ADMIN_TOKEN"
fi

echo "== relays v2"
call POST /api/v2/relays "" '{"name":"relay","host":"relay.example.com"}'
call POST /api/v2/relays "$ADMIN_TOKEN" '{}'
call POST /api/v2/relays "$ADMIN_TOKEN" '{"name":"Not A Slug","host":"relay.example.com"}'
call POST /api/v2/relays "$ADMIN_TOKEN" "{\"name\":\"relay-$RUN-local\",\"host\":\"127.0.0.1\"}"
call POST /api/v2/relays "$MEMBER_TOKEN" "{\"name\":\"relay-$RUN\",\"host\":\"8.8.8.8\"}"
call POST /api/v2/relays "$ADMIN_TOKEN" "{\"name\":\"relay-$RUN\",\"host\":\"8.8.8.8\"}"
RELAY_ID=$(field .id)
call POST /api/v2/relays "$ADMIN_TOKEN" "{\"name\":\"relay-$RUN\",\"host\":\"8.8.4.4\"}"
call GET "/api/v2/relays/${RELAY_ID:-$MISSING}" "$ADMIN_TOKEN"
call GET "/api/v2/relays/${RELAY_ID:-$MISSING}" "$MEMBER_TOKEN"
call GET "/api/v2/relays/$MISSING" "$ADMIN_TOKEN"
call GET "/api/v2/relays/${RELAY_ID:-$MISSING}/gateways" "$ADMIN_TOKEN"
call GET "/api/v2/relays/$MISSING/gateways" "$ADMIN_TOKEN"
call PATCH "/api/v2/relays/${RELAY_ID:-$MISSING}" "$ADMIN_TOKEN" "{\"name\":\"relay-$RUN-renamed\"}"
call PATCH "/api/v2/relays/${RELAY_ID:-$MISSING}" "$ADMIN_TOKEN" '{"host":"127.0.0.1"}'
call PATCH "/api/v2/relays/${RELAY_ID:-$MISSING}" "$MEMBER_TOKEN" '{"name":"other"}'
call PATCH "/api/v2/relays/$MISSING" "$ADMIN_TOKEN" '{"name":"other"}'
call POST "/api/v2/relays/${RELAY_ID:-$MISSING}/token-auth/generate-enrollment-token" "$MEMBER_TOKEN"
call POST "/api/v2/relays/$MISSING/token-auth/generate-enrollment-token" "$ADMIN_TOKEN"
call POST "/api/v2/relays/${RELAY_ID:-$MISSING}/token-auth/generate-enrollment-token" "$ADMIN_TOKEN"
RELAY_ENROLL_TOKEN=$(field .token)
call POST /api/v2/relays/login "" '{}'
call POST /api/v2/relays/login "" '{"method":"token","token":"not-a-token"}'
call POST /api/v2/relays/login "" "{\"method\":\"gcp\",\"relayId\":\"${RELAY_ID:-$MISSING}\",\"jwt\":\"not-a-jwt\"}"
call POST /api/v2/relays/login "" "{\"method\":\"token\",\"token\":\"${RELAY_ENROLL_TOKEN:-missing}\"}"
RELAY_TOKEN=$(field .accessToken)
call POST /api/v2/relays/connect "" '{}'
call POST /api/v2/relays/connect "$ADMIN_TOKEN" '{}'
call POST /api/v2/relays/connect "${RELAY_TOKEN:-none}" '{}'
call POST /api/v2/relays/heartbeat ""
call POST /api/v2/relays/heartbeat "$ADMIN_TOKEN"
call POST /api/v2/relays/heartbeat "${RELAY_TOKEN:-none}"
call POST "/api/v2/relays/${RELAY_ID:-$MISSING}/revoke" "$MEMBER_TOKEN"
call POST "/api/v2/relays/$MISSING/revoke" "$ADMIN_TOKEN"
call POST "/api/v2/relays/${RELAY_ID:-$MISSING}/revoke" "$ADMIN_TOKEN"
call POST /api/v2/relays/connect "${RELAY_TOKEN:-none}" '{}'
call GET "/api/v2/relays/${RELAY_ID:-$MISSING}" "$ADMIN_TOKEN"

echo "== relays v1"
call GET /api/v1/relays ""
call GET /api/v1/relays "$MEMBER_TOKEN"
call GET /api/v1/relays "$ADMIN_TOKEN"
call POST /api/v1/relays/register-instance-relay "" '{"host":"8.8.8.8","name":"instance-relay"}'
call POST /api/v1/relays/register-instance-relay "wrong-secret" '{"host":"8.8.8.8","name":"instance-relay"}'
call POST /api/v1/relays/heartbeat-instance-relay "wrong-secret" '{"name":"instance-relay"}'
if [ -n "${RELAY_AUTH_SECRET:-}" ]; then
  call POST /api/v1/relays/register-instance-relay "$RELAY_AUTH_SECRET" '{}'
  call POST /api/v1/relays/register-instance-relay "$RELAY_AUTH_SECRET" "{\"host\":\"8.8.8.8\",\"name\":\"instance-relay-$RUN\"}"
  call POST /api/v1/relays/heartbeat-instance-relay "$RELAY_AUTH_SECRET" '{"name":"missing-relay"}'
  call POST /api/v1/relays/heartbeat-instance-relay "$RELAY_AUTH_SECRET" "{\"name\":\"instance-relay-$RUN\"}"
fi
call POST /api/v1/relays/register-org-relay "" '{"host":"8.8.8.8","name":"org-relay"}'
call POST /api/v1/relays/register-org-relay "$ADMIN_TOKEN" '{"host":"8.8.8.8","name":"org-relay"}'
call POST /api/v1/relays/register-org-relay "$ADMIN_IDENTITY_TOKEN" '{}'
call POST /api/v1/relays/register-org-relay "$MEMBER_TOKEN" "{\"host\":\"8.8.8.8\",\"name\":\"legacy-relay-$RUN\"}"
call POST /api/v1/relays/register-org-relay "$ADMIN_IDENTITY_TOKEN" "{\"host\":\"127.0.0.1\",\"name\":\"legacy-relay-$RUN\"}"
call POST /api/v1/relays/register-org-relay "$ADMIN_IDENTITY_TOKEN" "{\"host\":\"8.8.8.8\",\"name\":\"legacy-relay-$RUN\"}"
call POST /api/v1/relays/heartbeat-org-relay "" '{"name":"x"}'
call POST /api/v1/relays/heartbeat-org-relay "$ADMIN_IDENTITY_TOKEN" '{}'
call POST /api/v1/relays/heartbeat-org-relay "$ADMIN_IDENTITY_TOKEN" '{"name":"missing-relay"}'
call POST /api/v1/relays/heartbeat-org-relay "$ADMIN_IDENTITY_TOKEN" "{\"name\":\"legacy-relay-$RUN\"}"
call GET /api/v1/relays "$ADMIN_TOKEN"
LEGACY_RELAY_ID=$(jq -r --arg n "legacy-relay-$RUN" '.[]? | select(.name == $n) | .id' <<<"$BODY" 2>/dev/null)
call POST "/api/v2/relays/${LEGACY_RELAY_ID:-$MISSING}/revoke" "$ADMIN_TOKEN"
call DELETE "/api/v1/relays/${LEGACY_RELAY_ID:-$MISSING}" "$MEMBER_TOKEN"
call DELETE "/api/v1/relays/${LEGACY_RELAY_ID:-$MISSING}" "$ADMIN_TOKEN"
call DELETE "/api/v1/relays/$MISSING" "$ADMIN_TOKEN"
call DELETE "/api/v1/relays/${RELAY_ID:-$MISSING}" "$ADMIN_TOKEN"
call GET /api/v1/relays "$ADMIN_TOKEN"

echo "== cleanup"
call POST "/api/v3/gateways/${GATEWAY_ID:-$MISSING}/revoke" "$MEMBER_TOKEN"
call POST "/api/v3/gateways/$MISSING/revoke" "$ADMIN_TOKEN"
call POST "/api/v3/gateways/${GATEWAY_ID:-$MISSING}/revoke" "$ADMIN_TOKEN"
call POST /api/v2/gateways/heartbeat "${GATEWAY_TOKEN:-none}"
call DELETE "/api/v2/gateways/${GATEWAY_ID:-$MISSING}" "$MEMBER_TOKEN"
call DELETE "/api/v2/gateways/${GATEWAY_ID:-$MISSING}" "$ADMIN_TOKEN"
call DELETE "/api/v2/gateways/${AWS_GATEWAY_ID:-$MISSING}" "$ADMIN_TOKEN"
call DELETE "/api/v2/gateways/$MISSING" "$ADMIN_TOKEN"
call GET /api/v2/gateways "$ADMIN_TOKEN"
call DELETE "/api/v1/gateway-pools/${POOL_ID:-$MISSING}" "$MEMBER_TOKEN"
call DELETE "/api/v1/gateway-pools/${POOL_ID:-$MISSING}" "$ADMIN_TOKEN"
call DELETE "/api/v1/gateway-pools/$MISSING" "$ADMIN_TOKEN"
call GET /api/v1/gateway-pools "$ADMIN_TOKEN"

echo "== proxied services"
# The create route is retired, so the service under test is inserted into both databases.
PROXIED_ID=$(cat /proc/sys/kernel/random/uuid)
for backend in ts go; do
  psql "$(db_uri $backend)" -q -v ON_ERROR_STOP=1 >/dev/null <<SQL
WITH folder AS (
  SELECT f.id FROM secret_folders f JOIN project_environments e ON e.id = f."envId"
  WHERE e."projectId" = '$PROJECT_ID' AND e.slug = 'dev' AND f."parentId" IS NULL AND f."isReserved" = false
), svc AS (
  INSERT INTO proxied_services (id, name, "hostPattern", "isEnabled", "folderId", "createdAt", "updatedAt")
  SELECT '$PROXIED_ID', 'svc-$RUN', 'api.example.com', true, folder.id, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z' FROM folder
  RETURNING id
)
INSERT INTO proxied_service_credentials (id, "serviceId", "secretKey", role, "headerName", "headerPrefix", "createdAt", "updatedAt")
SELECT '$(cat /proc/sys/kernel/random/uuid)', svc.id, 'API_KEY', 'header-rewrite', 'Authorization', 'Bearer', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z' FROM svc;
SQL
done
PS=/api/v1/proxied-services
FOLDER="projectId=$PROJECT_ID&environment=dev"
CREATE_BODY="{\"projectId\":\"$PROJECT_ID\",\"environment\":\"dev\",\"name\":\"new-$RUN\",\"hostPattern\":\"api.example.com\",\"credentials\":[{\"secretKey\":\"API_KEY\",\"role\":\"header-rewrite\",\"headerName\":\"Authorization\"}]}"
call POST $PS "" "$CREATE_BODY"
call POST $PS "$ADMIN_TOKEN" '{}'
call POST $PS "$ADMIN_TOKEN" "$CREATE_BODY"
call POST $PS "$MEMBER_TOKEN" "$CREATE_BODY"
call GET "$PS?$FOLDER" ""
call GET "$PS" "$ADMIN_TOKEN"
call GET "$PS?$FOLDER" "$ADMIN_TOKEN"
call GET "$PS?$FOLDER&secretPath=/nowhere" "$ADMIN_TOKEN"
call GET "$PS?$FOLDER" "$MEMBER_TOKEN"
call GET "$PS?$FOLDER" "$ADMIN_IDENTITY_TOKEN"
call GET "$PS/$PROXIED_ID" "$ADMIN_TOKEN"
call GET "$PS/$PROXIED_ID" "$MEMBER_TOKEN"
call GET "$PS/$MISSING" "$ADMIN_TOKEN"
call GET "$PS/not-a-uuid" "$ADMIN_TOKEN"
call GET "$PS/slug/svc-$RUN?$FOLDER" "$ADMIN_TOKEN"
call GET "$PS/slug/svc-$RUN?$FOLDER" "$MEMBER_TOKEN"
call GET "$PS/slug/missing-svc?$FOLDER" "$ADMIN_TOKEN"
call GET "$PS/slug/Not%20A%20Slug?$FOLDER" "$ADMIN_TOKEN"
call GET "$PS/slug/svc-$RUN" "$ADMIN_TOKEN"
call PATCH "$PS/$PROXIED_ID" "$ADMIN_TOKEN" '{"hostPattern":"https://api.example.com"}'
call PATCH "$PS/$PROXIED_ID" "$ADMIN_TOKEN" '{"credentials":[]}'
call PATCH "$PS/$PROXIED_ID" "$ADMIN_TOKEN" '{"credentials":[{"role":"header-rewrite"}]}'
call PATCH "$PS/$PROXIED_ID" "$ADMIN_TOKEN" '{"name":"Not A Slug"}'
call PATCH "$PS/$PROXIED_ID" "$MEMBER_TOKEN" '{"isEnabled":false}'
call PATCH "$PS/$MISSING" "$ADMIN_TOKEN" '{"isEnabled":false}'
call PATCH "$PS/$PROXIED_ID" "$ADMIN_TOKEN" '{"isEnabled":false}'
call PATCH "$PS/$PROXIED_ID" "$ADMIN_TOKEN" "{\"name\":\"svc-$RUN-renamed\",\"hostPattern\":\"*.example.com\"}"
call PATCH "$PS/$PROXIED_ID" "$ADMIN_TOKEN" '{"credentials":[{"dynamicSecretName":"missing-dynamic","dynamicSecretField":"TOKEN","role":"header-rewrite","headerName":"Authorization"}]}'
call GET "$PS/$PROXIED_ID" "$ADMIN_TOKEN"
call POST "$PS/$PROXIED_ID/report-usage" ""
call POST "$PS/$PROXIED_ID/report-usage" "$MEMBER_TOKEN"
call POST "$PS/$MISSING/report-usage" "$ADMIN_TOKEN"
call POST "$PS/$PROXIED_ID/report-usage" "$ADMIN_TOKEN"
call POST "$PS/$PROXIED_ID/report-usage" "$ADMIN_TOKEN"
call DELETE "$PS/$PROXIED_ID" "$MEMBER_TOKEN"
call DELETE "$PS/$MISSING" "$ADMIN_TOKEN"
call DELETE "$PS/$PROXIED_ID" "$ADMIN_TOKEN"
call DELETE "$PS/$PROXIED_ID" "$ADMIN_TOKEN"
call GET "$PS?$FOLDER" "$ADMIN_TOKEN"

echo
echo "diffs for gateway routes:"
curl -s "$PROXY/__shadow/summary" | jq -c '.' 2>/dev/null | head -c 2000
echo
