#!/usr/bin/env bash
set -euo pipefail

base=${SHADOW_URL:-http://127.0.0.1:8080}
alerts=/api/v1/alerts
missing=00000000-0000-4000-8000-000000000001
slack=/api/v1/workflow-integrations/slack/${ALERT_SLACK_ID:-$missing}/alert-count
empty='{}'
list="$alerts/?resourceType=secret.reminder"

request() {
  local method=$1 path=$2 token=${3:-} data=${4:-}
  local -a headers=()
  if [[ -n $token ]]; then headers+=(-H "Authorization: Bearer $token"); fi
  if [[ -n $data ]]; then headers+=(-H 'Content-Type: application/json' --data "$data"); fi
  curl -sS -w '\n%{http_code}' -X "$method" "${headers[@]}" "$base$path"
}

probe() {
  local result
  result=$(request "$@")
  printf '%s %s %s\n' "$1" "$2" "${result##*$'\n'}"
}

exercise() {
  local token=${1:-} id=${2:-$missing}
  probe POST "$alerts/" "$token" "${ALERT_CREATE_JSON:-$empty}"
  probe GET "$list" "$token"
  probe GET "$alerts/$id" "$token"
  probe PATCH "$alerts/$id" "$token" '{"enabled":false}'
  probe DELETE "$alerts/$id" "$token"
  probe POST "$alerts/channels/test" "$token" "${ALERT_CHANNEL_TEST_JSON:-$empty}"
  probe GET "$slack" "$token"
}

exercise
if [[ -n ${ALERT_WRONG_ACTOR_JWT:-} ]]; then
  exercise "$ALERT_WRONG_ACTOR_JWT" "${ALERT_EXISTING_ID:-$missing}"
fi
if [[ -n ${ALERT_JWT:-} ]]; then
  probe POST "$alerts/" "$ALERT_JWT" '{}'
  probe GET "$alerts/$missing" "$ALERT_JWT"
  probe GET "$slack" "$ALERT_JWT"
  if [[ -n ${ALERT_CHANNEL_TEST_JSON:-} ]]; then
    probe POST "$alerts/channels/test" "$ALERT_JWT" "$ALERT_CHANNEL_TEST_JSON"
  fi
  if [[ -n ${ALERT_CREATE_JSON:-} ]]; then
    created=$(request POST "$alerts/" "$ALERT_JWT" "$ALERT_CREATE_JSON")
    printf 'POST %s/ %s\n' "$alerts" "${created##*$'\n'}"
    id=$(python3 -c 'import json, sys; print(json.load(sys.stdin)["alert"]["id"])' <<<"${created%$'\n'*}")
    probe GET "$alerts/$id" "$ALERT_JWT"
    probe GET "$list" "$ALERT_JWT"
    probe PATCH "$alerts/$id" "$ALERT_JWT" '{"enabled":false}'
    probe GET "$alerts/$id" "$ALERT_JWT"
    probe DELETE "$alerts/$id" "$ALERT_JWT"
    probe GET "$alerts/$id" "$ALERT_JWT"
  fi
fi
