#!/usr/bin/env bash
set -euo pipefail

base="${SHADOW_URL:-http://127.0.0.1:8080}/api/v1/reminders/secrets"
secret_id="${REMINDER_SECRET_ID:-00000000-0000-4000-8000-000000000001}"
missing_id=00000000-0000-4000-8000-000000000002
request() {
  local method="$1" target="$2" token="$3" data="${4:-}"
  local args=(-sS -o /dev/null -w "%{http_code}" -X "$method")
  if [[ -n "$token" ]]; then args+=(-H "Authorization: Bearer $token"); fi
  if [[ -n "$data" ]]; then args+=(-H 'Content-Type: application/json' --data "$data"); fi
  printf '%s %s %s\n' "$method" "$target" "$(curl "${args[@]}" "$base/$target")"
}

request GET "$secret_id" ""
request POST "$secret_id" "" '{"repeatDays":2}'
request DELETE "$secret_id" ""

if [[ -n "${REMINDER_WRONG_ACTOR_JWT:-}" ]]; then
  request GET "$secret_id" "$REMINDER_WRONG_ACTOR_JWT"
  request POST "$secret_id" "$REMINDER_WRONG_ACTOR_JWT" '{"repeatDays":2}'
  request DELETE "$secret_id" "$REMINDER_WRONG_ACTOR_JWT"
fi
if [[ -n "${REMINDER_JWT:-}" && -n "${REMINDER_SECRET_ID:-}" ]]; then
  request POST "$secret_id" "$REMINDER_JWT" '{}'
  request GET "$missing_id" "$REMINDER_JWT"
  request POST "$secret_id" "$REMINDER_JWT" '{"repeatDays":2,"fromDate":"2026-10-07T00:00:00.000Z","message":"Rotate"}'
  request GET "$secret_id" "$REMINDER_JWT"
  request DELETE "$secret_id" "$REMINDER_JWT"
  request GET "$secret_id" "$REMINDER_JWT"
fi
