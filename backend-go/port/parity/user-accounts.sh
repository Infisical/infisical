#!/usr/bin/env bash
# Drives the user-accounts routes through the shadowdiff proxy (port/shadowdiff/run.sh), which sends
# every request to both backends and records differences in diffs.jsonl. Re-runnable: it creates no
# state that a later run trips over.
set -u
BASE=${BASE:-http://127.0.0.1:8080}

call() { # method path [body] [extra curl args...]
  local method=$1 path=$2 body=${3:-}
  shift 3 2>/dev/null || shift $#
  if [ -n "$body" ]; then
    curl -s -o /dev/null -w "%{http_code} $method $path\n" -X "$method" "$BASE$path" -H 'Content-Type: application/json' -d "$body" "$@"
  else
    curl -s -o /dev/null -w "%{http_code} $method $path\n" -X "$method" "$BASE$path" "$@"
  fi
}

bad='-H Authorization:Bearer\ not-a-jwt'

echo "== missing token"
for route in \
  "GET /api/v1/user" "GET /api/v2/users/me" "GET /api/v1/user/me/totp" "POST /api/v1/user/me/totp/register" \
  "POST /api/v1/user/me/totp/verify" "DELETE /api/v1/user/me/totp" "GET /api/v1/user/me/mfa/recovery-codes" \
  "POST /api/v1/user/me/mfa/recovery-codes" "GET /api/v1/user/me/webauthn" "PATCH /api/v2/users/me/mfa" \
  "POST /api/v2/users/me/mfa/enroll" "POST /api/v2/users/me/mfa/activate" "POST /api/v2/users/me/mfa/deactivate" \
  "POST /api/v2/mfa-sessions/00000000-0000-0000-0000-000000000000/verify" \
  "GET /api/v2/mfa-sessions/00000000-0000-0000-0000-000000000000/status" \
  "POST /api/v3/auth/select-organization" "GET /api/v1/admin/user-management/users" \
  "PATCH /api/v1/admin/user-management/users/00000000-0000-0000-0000-000000000000/admin-access" \
  "DELETE /api/v1/admin/user-management/users/00000000-0000-0000-0000-000000000000/admin-access" \
  "PATCH /api/v1/admin/config" "GET /api/v2/users/me/sessions" "DELETE /api/v2/users/me/sessions"; do
  set -- $route
  call "$1" "$2" '{}'
done

echo "== sign-in MFA bearer check"
for route in "POST /api/v2/auth/mfa/send" "GET /api/v2/auth/mfa/check/totp" "POST /api/v2/auth/mfa/verify" \
  "POST /api/v2/auth/mfa/verify/recovery-code" "GET /api/v2/auth/mfa/check/webauthn" "GET /api/v2/auth/mfa/methods"; do
  set -- $route
  call "$1" "$2" '{}'
  call "$1" "$2" '{}' -H 'Authorization: Basic abc'
  call "$1" "$2" '{}' -H 'Authorization: Bearer not-a-jwt'
done

echo "== invalid bodies on public routes"
call POST /api/v3/auth/login1 '{}'
call POST /api/v3/auth/login2 '{}'
call POST /api/v3/auth/login '{"email":"nobody@example.com","password":"x"}' -H 'User-Agent: parity'
call POST /api/v1/auth/token '{}'
call POST /api/v1/auth/logout '{}'

echo "== unlock link with a bad token redirects"
call GET "/api/v1/user/00000000-0000-0000-0000-000000000000/unlock?token=bad" ''

echo "== instance config reads"
call GET /api/v1/admin/config ''
call GET /api/status ''
