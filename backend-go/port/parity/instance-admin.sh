#!/usr/bin/env bash
# Drives the instance-admin (server admin) routes through the shadowdiff proxy (port/shadowdiff/run.sh).
# Run it against fresh databases: the first signup sets the instance up. SETUP=bootstrap sets it up with
# POST /admin/bootstrap instead and drives the admin routes with the machine identity token it returns.
set -u
BASE=${BASE:-http://127.0.0.1:8080}
EMAIL=${EMAIL:-admin-parity@example.com}
PASSWORD=${PASSWORD:-Parity-Password-123!}
UA='User-Agent: Mozilla/5.0 parity'
J='Content-Type: application/json'

req() { # method path [body] [extra curl args...] -> prints body, status on stderr
  local method=$1 path=$2 body=${3:-}
  shift 3 2>/dev/null || shift $#
  local out
  if [ -n "$body" ]; then
    out=$(curl -s -w '\n%{http_code}' -X "$method" "$BASE$path" -H "$J" -d "$body" "$@")
  else
    out=$(curl -s -w '\n%{http_code}' -X "$method" "$BASE$path" "$@")
  fi
  echo "${out##*$'\n'} $method $path" >&2
  printf '%s' "${out%$'\n'*}"
}

echo "== config before setup"
req GET /api/v1/admin/config >/dev/null

if [ "${SETUP:-signup}" = bootstrap ]; then
  echo "== bootstrap validation"
  req POST /api/v1/admin/bootstrap '{}' >/dev/null
  req POST /api/v1/admin/bootstrap '{"email":" x ","password":"  ","organization":""}' >/dev/null
  echo "== bootstrap"
  boot=$(req POST /api/v1/admin/bootstrap "{\"email\":\"$EMAIL\",\"password\":\"$PASSWORD\",\"organization\":\"Parity Org\"}")
  ORG_ID=$(jq -r '.organization.id // empty' <<<"$boot")
  IDENTITY_TOKEN=$(jq -r '.identity.credentials.token // empty' <<<"$boot")
  req POST /api/v1/admin/bootstrap "{\"email\":\"$EMAIL\",\"password\":\"$PASSWORD\",\"organization\":\"Parity Org\"}" >/dev/null
  req POST /api/v1/admin/signup "{\"email\":\"other-$EMAIL\",\"password\":\"$PASSWORD\",\"firstName\":\"Ada\"}" -H "$UA" >/dev/null
  req GET /api/v1/admin/config '' -H "Authorization: Bearer $IDENTITY_TOKEN" >/dev/null
else
echo "== signup validation"
req POST /api/v1/admin/signup '{}' >/dev/null
req POST /api/v1/admin/signup '{"email":"not-an-email","password":"short","firstName":"  "}' >/dev/null
req POST /api/v1/admin/signup "{\"email\":\"$EMAIL\",\"password\":\"$PASSWORD\",\"firstName\":\"Ada\",\"organizationName\":\"bad/name\"}" >/dev/null
req POST /api/v1/admin/signup "{\"email\":\"$EMAIL\",\"password\":\"$PASSWORD\",\"firstName\":\"Ada\",\"setupToken\":\"$(printf 'x%.0s' {1..40})\"}" >/dev/null

echo "== signup"
signup=$(req POST /api/v1/admin/signup "{\"email\":\"$EMAIL\",\"password\":\"$PASSWORD\",\"firstName\":\"Ada\",\"lastName\":\"Lovelace\",\"organizationName\":\"Parity Org\"}" -H "$UA")
ORG_ID=$(jq -r '.organization.id // empty' <<<"$signup")
req POST /api/v1/admin/signup "{\"email\":\"$EMAIL\",\"password\":\"$PASSWORD\",\"firstName\":\"Ada\",\"organizationName\":\"Parity Org\"}" -H "$UA" >/dev/null
req POST /api/v1/admin/signup "{\"email\":\"other-$EMAIL\",\"password\":\"$PASSWORD\",\"firstName\":\"Ada\"}" -H "$UA" >/dev/null
req POST /api/v1/admin/bootstrap "{\"email\":\"other-$EMAIL\",\"password\":\"$PASSWORD\",\"organization\":\"Other\"}" >/dev/null
fi

echo "== config after setup"
req GET /api/v1/admin/config >/dev/null

echo "== login"
login=$(req POST /api/v3/auth/login "{\"email\":\"$EMAIL\",\"password\":\"$PASSWORD\"}" -H "$UA")
TOKEN=$(jq -r '.accessToken // .token // empty' <<<"$login")
selected=$(req POST /api/v3/auth/select-organization "{\"organizationId\":\"$ORG_ID\"}" -H "$UA" -H "Authorization: Bearer $TOKEN")
TOKEN=$(jq -r '.token // empty' <<<"$selected")
AUTH="Authorization: Bearer $TOKEN"
req GET /api/v1/user '' -H "$AUTH" >/dev/null
req GET /api/v2/users/me/organizations '' -H "$AUTH" >/dev/null
req GET "/api/v1/organization/$ORG_ID" '' -H "$AUTH" >/dev/null
req GET /api/v1/admin/config '' -H "$AUTH" >/dev/null

echo "== update config"
req PATCH /api/v1/admin/config '{}' >/dev/null
req PATCH /api/v1/admin/config '{}' -H "$AUTH" >/dev/null
req PATCH /api/v1/admin/config '{"enabledLoginMethods":[],"authConsentContent":"<script>x</script>","allowedStorageHostnames":["Bad Host","ok.example.com:9000"],"envOverrides":{"NOPE":"1"}}' -H "$AUTH" >/dev/null
req PATCH /api/v1/admin/config '{"enabledLoginMethods":["google"]}' -H "$AUTH" >/dev/null
req PATCH /api/v1/admin/config '{"allowSignUp":false,"allowedSignUpDomain":"Example.com","authConsentContent":"  <b>Consent</b> text  ","allowedStorageHostnames":["MinIO.example.com:9000"],"enabledLoginMethods":["email","google"]}' -H "$AUTH" >/dev/null
req PATCH /api/v1/admin/config '{"allowedSignUpDomain":null,"defaultAuthOrgId":null,"trustLdapEmails":true}' -H "$AUTH" >/dev/null
req GET /api/v1/admin/config '' -H "$AUTH" >/dev/null

if [ -n "${ADMIN_ROUTES:-}" ]; then
  # shellcheck source=/dev/null
  . "$ADMIN_ROUTES"
fi
