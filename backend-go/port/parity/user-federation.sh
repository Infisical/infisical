#!/usr/bin/env bash
# Parity run for the user-federation unit: sends every ported route through the shadowdiff proxy
# (happy path, rejections, follow-up reads) and lists the mismatches it recorded for them.
#
# The happy paths need an entitled plan, so start the license stub before the backends:
#
#   python3 backend-go/port/parity/user-federation-license.py &
#   LICENSE_SERVER_URL=http://127.0.0.1:4300 LICENSE_KEY=parity-license \
#     PG_ADMIN_URI=... REDIS_URL=... backend-go/port/shadowdiff/run.sh
#   PG_ADMIN_URI=... backend-go/port/parity/user-federation.sh
#
# The Go backend has no sign-up or sign-in routes yet, so the first run signs an admin up on the
# TS backend, copies the TS database to a new one, and restarts the Go backend on the copy: both
# then hold the same user, org and session, and one access token works on both. Later runs reuse
# that admin (state in $OUT/parity-user-federation.env). Needs psql, pg_dump, curl, python3, openssl.
set -euo pipefail
ROOT=$(git -C "$(dirname "$0")" rev-parse --show-toplevel)
OUT=${OUT:-$ROOT/.shadow}
TS=http://127.0.0.1:4100
PROXY=http://127.0.0.1:8080
STATE=$OUT/parity-user-federation.env

json() { python3 -c "import json,sys; d=json.load(sys.stdin); print(d$1)"; }
proc_env() { tr '\0' '\n' <"/proc/$1/environ" | sed -n "s/^$2=//p"; }

seed() {
  : "${PG_ADMIN_URI:?set PG_ADMIN_URI to seed the two databases}"
  local signup token org ts_db go_pid go_db base
  # Kept, so a seed that fails later can be run again: the instance takes one admin sign-up.
  [ -s "$OUT/parity-signup.json" ] || curl -sf -X POST "$TS/api/v1/admin/signup" -H 'content-type: application/json' -d '{
    "email":"parity-admin@example.com","password":"Parity-Passw0rd!-x9Q","firstName":"Parity",
    "lastName":"Admin","organizationName":"Parity Org"}' >"$OUT/parity-signup.json"
  signup=$(cat "$OUT/parity-signup.json")
  token=$(json "['token']" <<<"$signup")
  org=$(json "['organization']['id']" <<<"$signup")
  token=$(curl -sf -X POST "$TS/api/v3/auth/select-organization" -H "authorization: Bearer $token" \
    -H 'content-type: application/json' -H 'user-agent: parity' -d "{\"organizationId\":\"$org\"}" | json "['token']")

  # run.sh names the two databases shadow_ts_<stamp> and shadow_go_<stamp>.
  go_pid=$(cat "$OUT/go.pid")
  ts_db=$(proc_env "$go_pid" DB_CONNECTION_URI | sed 's|/shadow_go_|/shadow_ts_|')
  # An SSO config needs a verified email domain; verifying one for real needs a DNS record.
  psql "$ts_db" -qc "INSERT INTO email_domains (\"orgId\", domain, \"verificationCode\", \"verificationRecordName\", status, \"verifiedAt\", \"codeExpiresAt\")
    SELECT '$org', 'example.com', 'parity', '_infisical.example.com', 'verified', now(), now() + interval '1 day'
    WHERE NOT EXISTS (SELECT 1 FROM email_domains WHERE \"orgId\" = '$org')"

  base=${PG_ADMIN_URI%/*}
  go_db=shadow_go_seeded_$(date +%s)
  psql "$PG_ADMIN_URI" -qc "CREATE DATABASE $go_db"
  pg_dump "$ts_db" | psql "$base/$go_db" -q >/dev/null
  mapfile -d '' go_env <"/proc/$go_pid/environ"
  kill "$go_pid"
  while kill -0 "$go_pid" 2>/dev/null; do sleep 0.2; done
  env -i "${go_env[@]}" DB_CONNECTION_URI="$base/$go_db" setsid nohup "$OUT/infisical-go" </dev/null >>"$OUT/go.log" 2>&1 &
  echo $! >"$OUT/go.pid"
  for _ in $(seq 1 60); do curl -sf http://127.0.0.1:4200/api/status >/dev/null && break; sleep 1; done
  printf 'TOKEN=%s\nORG=%s\nTS_DB=%s\n' "$token" "$org" "$ts_db" >"$STATE"
}

[ -f "$STATE" ] || seed
# shellcheck disable=SC1090
source "$STATE"

# call METHOD PATH [BODY] sends one request as the admin and prints the TS status.
AUTH="authorization: Bearer $TOKEN"
LAST=$OUT/parity-last.json
call() {
  local method=$1 path=$2 body=${3-}
  local args=(-s -o "$LAST" -w '%{http_code}' -X "$method" "$PROXY$path" -H "$AUTH" -H 'user-agent: parity')
  [ -n "$body" ] && args+=(-H 'content-type: application/json' -d "$body")
  echo "$(curl "${args[@]}") $method $path"
}
anonymous() { AUTH="x-parity: anonymous" call "$@"; }
last() { json "$1" <"$LAST"; }
nobody=00000000-0000-4000-8000-000000000000

echo "== organization SSO settings"
anonymous GET /api/v1/organization/sso-settings
call GET /api/v1/organization/sso-settings
call PATCH /api/v1/organization/sso-settings '{"ssoMfaTrust":"sometimes"}'
call PATCH /api/v1/organization/sso-settings '{"authEnforced":true}'
call PATCH /api/v1/organization/sso-settings '{"bypassOrgAuthEnabled":true,"trustSsoEmails":true,"ssoMfaTrust":"signal"}'
call GET /api/v1/organization/sso-settings
call PATCH /api/v1/organization/sso-settings '{"bypassOrgAuthEnabled":false,"trustSsoEmails":false,"ssoMfaTrust":"none"}'
call PATCH /api/v1/organization/sso-settings '{"googleSsoAuthEnforced":true}'
call PATCH /api/v1/organization/sso-settings '{"googleSsoAuthEnforced":false}'

echo "== SCIM tokens and events"
anonymous GET "/api/v1/scim/scim-tokens?organizationId=$ORG"
call GET /api/v1/scim/scim-tokens
call GET "/api/v1/scim/scim-tokens?organizationId=$nobody"
call POST /api/v1/scim/scim-tokens "{\"organizationId\":\"$ORG\",\"ttlDays\":1000}"
call POST /api/v1/scim/scim-tokens "{\"organizationId\":\"$nobody\",\"description\":\"other org\"}"
call POST /api/v1/scim/scim-tokens "{\"organizationId\":\"$ORG\",\"description\":\"parity\",\"ttlDays\":30}"
scim_token_id=$(python3 -c "import json,base64,sys; t=json.load(open('$LAST'))['scimToken'].split('.')[1]; print(json.loads(base64.urlsafe_b64decode(t+'=='))['scimTokenId'])")
call POST /api/v1/scim/scim-tokens "{\"organizationId\":\"$ORG\"}"
call GET "/api/v1/scim/scim-tokens?organizationId=$ORG"
call GET /api/v1/scim/scim-events
call GET "/api/v1/scim/scim-events?limit=500"
call GET "/api/v1/scim/scim-events?since=1d&limit=5&offset=0"
call DELETE "/api/v1/scim/scim-tokens/$nobody"
call DELETE "/api/v1/scim/scim-tokens/not-a-uuid"
call DELETE "/api/v1/scim/scim-tokens/$scim_token_id"
call DELETE "/api/v1/scim/scim-tokens/$scim_token_id"
call GET "/api/v1/scim/scim-tokens?organizationId=$ORG"

echo "== external group org role mappings"
anonymous GET /api/v1/scim/group-org-role-mappings
call GET /api/v1/scim/group-org-role-mappings
call PUT /api/v1/scim/group-org-role-mappings '{}'
call PUT /api/v1/scim/group-org-role-mappings '{"mappings":[{"groupName":"Engineers","roleSlug":"no-such-role"}]}'
call PUT /api/v1/scim/group-org-role-mappings '{"mappings":[{"groupName":"Engineers","roleSlug":"member"},{"groupName":"Engineers","roleSlug":"admin"}]}'
call PUT /api/v1/scim/group-org-role-mappings '{"mappings":[{"groupName":"Engineers","roleSlug":"member"},{"groupName":"Owners","roleSlug":"admin"}]}'
call GET /api/v1/scim/group-org-role-mappings
call PUT /api/v1/scim/group-org-role-mappings '{"mappings":[]}'
call GET /api/v1/scim/group-org-role-mappings

echo "== GitHub org sync config"
anonymous GET /api/v1/github-org-sync-config
call GET /api/v1/github-org-sync-config
call POST /api/v1/github-org-sync-config '{}'
call PATCH /api/v1/github-org-sync-config '{"isActive":false}'
call DELETE /api/v1/github-org-sync-config
call POST /api/v1/github-org-sync-config/sync-all-teams
call POST /api/v1/github-org-sync-config '{"githubOrgName":"Infisical","isActive":false}'
call GET /api/v1/github-org-sync-config
call PATCH /api/v1/github-org-sync-config '{"isActive":true}'
call POST /api/v1/github-org-sync-config '{"githubOrgName":"Infisical"}'
call GET /api/v1/github-org-sync-config
call DELETE /api/v1/github-org-sync-config
call GET /api/v1/github-org-sync-config

echo "== SAML config"
cert=$(openssl req -x509 -newkey rsa:2048 -nodes -keyout /dev/null -subj /CN=parity-idp -days 1 2>/dev/null | python3 -c "import json,sys; print(json.dumps(sys.stdin.read()))")
saml="\"authProvider\":\"okta-saml\",\"entryPoint\":\"https://idp.example.com/sso\",\"issuer\":\"https://idp.example.com\",\"cert\":$cert"
for base in /api/v1/sso/saml/config /api/v1/sso/config; do
  anonymous GET "$base?organizationId=$ORG"
  call GET "$base?organizationId=$ORG"
  call GET "$base"
  call PATCH "$base" "{\"organizationId\":\"$ORG\",\"isActive\":true}"
  call POST "$base" "{\"organizationId\":\"$ORG\",\"isActive\":false}"
  call POST "$base" "{\"organizationId\":\"$ORG\",\"isActive\":false,$saml,\"authProvider\":\"nope\"}"
  call POST "$base" "{\"organizationId\":\"$nobody\",\"isActive\":false,$saml}"
  call POST "$base" "{\"organizationId\":\"$ORG\",\"isActive\":false,$saml,\"mfaSignalAttribute\":\"amr\",\"mfaAttributeValues\":[\"mfa\"]}"
  call POST "$base" "{\"organizationId\":\"$ORG\",\"isActive\":false,$saml}"
  call GET "$base?organizationId=$ORG"
  call PATCH "$base" "{\"organizationId\":\"$ORG\",\"isActive\":true,\"enableGroupSync\":true,\"mfaSignalAttribute\":null}"
  call PATCH "$base" "{\"organizationId\":\"$ORG\",\"entryPoint\":\"https://idp.example.com/sso2\",\"authProvider\":\"azure-saml\"}"
  call PATCH "$base" "{\"organizationId\":\"$ORG\",\"authProvider\":\"nope\"}"
  call GET "$base?organizationId=$ORG"
  call DELETE /api/v1/sso/saml/config
  call DELETE /api/v1/sso/saml/config
  call GET "$base?organizationId=$ORG"
done

echo "== OIDC config"
oidc='"configurationType":"custom","issuer":"https://idp.example.com","authorizationEndpoint":"https://idp.example.com/authorize","jwksUri":"https://idp.example.com/jwks","tokenEndpoint":"https://idp.example.com/token","userinfoEndpoint":"https://idp.example.com/userinfo","clientId":"parity-client","clientSecret":"parity-secret"'
base=/api/v1/sso/oidc/config
anonymous GET "$base?organizationId=$ORG"
call GET "$base?organizationId=$ORG"
call GET "$base"
call PATCH "$base" "{\"organizationId\":\"$ORG\",\"isActive\":true}"
call POST "$base" "{\"organizationId\":\"$ORG\",\"isActive\":false}"
call POST "$base" "{\"organizationId\":\"$ORG\",\"isActive\":false,\"configurationType\":\"custom\",\"clientId\":\"a\",\"clientSecret\":\"b\"}"
call POST "$base" "{\"organizationId\":\"$ORG\",\"isActive\":false,\"configurationType\":\"discoveryURL\",\"clientId\":\"a\",\"clientSecret\":\"b\"}"
call POST "$base" "{\"organizationId\":\"$ORG\",\"isActive\":false,$oidc,\"jwksUri\":\"http://127.0.0.1/jwks\"}"
call POST "$base" "{\"organizationId\":\"$ORG\",\"isActive\":false,$oidc,\"jwtSignatureAlgorithm\":\"none\"}"
call POST "$base" "{\"organizationId\":\"$nobody\",\"isActive\":false,$oidc}"
call POST "$base" "{\"organizationId\":\"$ORG\",\"isActive\":false,$oidc,\"allowedEmailDomains\":\"example.com, example.org\",\"additionalScopes\":[\"groups\",\"openid\"]}"
call POST "$base" "{\"organizationId\":\"$ORG\",\"isActive\":false,$oidc}"
call GET "$base?organizationId=$ORG"
call PATCH "$base" "{\"organizationId\":\"$ORG\",\"isActive\":true,\"manageGroupMemberships\":true,\"groupsClaim\":\"roles\"}"
call PATCH "$base" "{\"organizationId\":\"$ORG\",\"clientSecret\":\"rotated\",\"jwtSignatureAlgorithm\":\"RS512\",\"mfaAmrValues\":[\"mfa\",\"otp\"]}"
call PATCH "$base" "{\"organizationId\":\"$ORG\",\"tokenEndpoint\":\"http://169.254.169.254/token\"}"
call GET "$base?organizationId=$ORG"
call GET /api/v1/organization/sso-settings
call DELETE "$base?organizationId=$ORG"
call DELETE "$base?organizationId=$ORG"
call GET "$base?organizationId=$ORG"

echo "== LDAP config and group maps"
# Happy paths need a directory: docker run -d -p 3389:389 osixia/openldap:1.5.0 (admin / dc=example,dc=org).
LDAP_URL="${LDAP_URL:-ldap://127.0.0.1:3389}"
ldap="\"url\":\"$LDAP_URL\",\"bindDN\":\"cn=admin,dc=example,dc=org\",\"bindPass\":\"admin\",\"searchBase\":\"dc=example,dc=org\",\"groupSearchBase\":\"dc=example,dc=org\""
for base in /api/v1/sso/ldap/config /api/v1/ldap/config; do
  anonymous GET "$base"
  call GET "$base"
  call PATCH "$base" '{"isActive":true}'
  call POST "$base" '{"isActive":false}'
  call POST "$base" "{\"isActive\":false,$ldap,\"url\":\"$(printf 'l%.0s' $(seq 1 300))\"}"
  call POST "$base" "{\"isActive\":false,$ldap,\"clientCertificate\":\"only-half\"}"
  call POST "$base" "{\"isActive\":false,$ldap,\"caCert\":\"not a certificate\"}"
  call POST "$base" "{\"isActive\":false,$ldap,\"bindPass\":\"wrong\"}"
  call POST "$base/test-connection" '{"url":"ldap://127.0.0.1:3389"}'
  call POST "$base/test-connection" "{$ldap,\"caCert\":\"\"}"
  call POST "$base/test-connection" "{$ldap,\"caCert\":\"\",\"bindPass\":\"wrong\"}"
  call POST "$base/test-connection" '{"url":"ldap://no-such-host.invalid","bindDN":"cn=a","bindPass":"b","caCert":""}'
  call POST "$base" "{\"isActive\":false,$ldap}"
  call POST "$base" "{\"isActive\":false,$ldap}"
  call GET "$base"
  config=$(last '["id"]' 2>/dev/null || echo "$nobody")
  call PATCH "$base" '{"searchFilter":"(cn={{username}})","uniqueUserAttribute":"uid"}'
  call PATCH "$base" '{"bindPass":"wrong"}'
  call PATCH "$base" '{"clientCertificate":"only-half"}'
  call GET "$base"
  call GET "$base/not-a-uuid/group-maps"
  call GET "$base/$nobody/group-maps"
  call GET "$base/$config/group-maps"
  call POST "$base/$config/group-maps" '{"ldapGroupCN":"","groupSlug":"x"}'
  call POST "$base/$config/group-maps" '{"ldapGroupCN":"admin","groupSlug":"no-such-group"}'
  call DELETE "$base/$config/group-maps/$nobody"
  call GET /api/v1/organization/sso-settings
  call DELETE /api/v1/sso/ldap/config
  call DELETE "$base"
  call GET "$base"
done

echo "== SCIM protocol"
# A SCIM token issued through the proxy exists on the TS backend only (each backend stores its own
# row under its own id), so the token is issued on TS and its row copied to the Go database.
ts_db=$TS_DB
go_db=$(proc_env "$(cat "$OUT/go.pid")" DB_CONNECTION_URI)
scim_token=$(curl -sf -X POST "$TS/api/v1/scim/scim-tokens" -H "$AUTH" -H 'content-type: application/json' \
  -d "{\"organizationId\":\"$ORG\",\"description\":\"parity protocol\"}" | json "['scimToken']")
psql "$ts_db" -qAtc "COPY (SELECT * FROM scim_tokens WHERE description = 'parity protocol' ORDER BY \"createdAt\" DESC LIMIT 1) TO STDOUT" |
  psql "$go_db" -qc "COPY scim_tokens FROM STDIN"
scim() { AUTH="authorization: Bearer $scim_token" call "$@"; }
scim_reads() {
  scim GET /api/v1/scim/ServiceProviderConfig
  scim GET /api/v1/scim/Users
  scim GET "/api/v1/scim/Users?startIndex=1&count=1"
  scim GET "/api/v1/scim/Users?startIndex=5&count=1"
  scim GET "/api/v1/scim/Users?filter=userName%20eq%20%22nobody%22"
  scim GET "/api/v1/scim/Users?filter=name.givenName%20eq%20%22Parity%22%20and%20active%20eq%20true"
  scim GET "/api/v1/scim/Users?filter=bad(("
  scim GET "/api/v1/scim/Users/$nobody"
  scim GET /api/v1/scim/Users/not-a-uuid
  scim GET /api/v1/scim/Groups
  scim GET "/api/v1/scim/Groups?excludedAttributes=members"
  scim GET "/api/v1/scim/Groups?filter=displayName%20eq%20%22nobody%22"
  scim GET "/api/v1/scim/Groups?filter=id%20eq%20%22not-a-uuid%22"
  scim GET "/api/v1/scim/Groups?filter=name%20eq%20%22x%22"
  scim GET "/api/v1/scim/Groups/$nobody"
  scim GET "/api/v1/scim/Groups/$nobody?excludedAttributes=members"
}
anonymous GET /api/v1/scim/Users
call GET /api/v1/scim/Users
scim_reads
# Enabling SCIM through the API needs an active SAML or OIDC config; the reads only need the flag.
for db in "$ts_db" "$go_db"; do psql "$db" -qc "UPDATE organizations SET \"scimEnabled\" = true WHERE id = '$ORG'"; done
scim_reads
scim GET /api/v1/scim/Users
member=$(last "['Resources'][0]['id']")
scim GET "/api/v1/scim/Users/$member"
call GET "/api/v1/scim/scim-events?limit=5"
for db in "$ts_db" "$go_db"; do psql "$db" -qc "UPDATE organizations SET \"scimEnabled\" = false WHERE id = '$ORG'"; done

echo "== mismatches recorded for user-federation routes"
python3 - "$OUT/diffs.jsonl" <<'PY'
import collections, json, re, sys
owned = re.compile(r"^/api/v1/(sso|scim|ldap|oauth|github-org-sync-config|organization/sso-settings)\b")
seen = collections.OrderedDict()
for line in open(sys.argv[1]):
    entry = json.loads(line)
    path = entry.get("path", "")
    if owned.match(path):
        seen.setdefault((entry.get("method"), path.split("?")[0]), []).append(entry)
for (method, path), entries in seen.items():
    print(f"{len(entries):3d} {method} {path}")
print(f"{sum(len(e) for e in seen.values())} mismatches on {len(seen)} routes")
PY
