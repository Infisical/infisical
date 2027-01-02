#!/usr/bin/env bash
set -euo pipefail

base=${SHADOW_URL:-http://127.0.0.1:8080}
root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)
domains=$root/internal/domain/platform
prefix=/api/v1/workflow-integrations
ai=/api/v1/organization/ai-config
missing=00000000-0000-4000-8000-000000000001
slack_id=${SLACK_INTEGRATION_ID:-$missing}
teams_id=${TEAMS_INTEGRATION_ID:-$missing}

request() {
  local method=$1 path=$2 token=${3:-} data=${4:-}
  local -a opts=()
  if [[ -n $token ]]; then opts+=(-H "Authorization: Bearer $token"); fi
  if [[ -n $data ]]; then opts+=(-H 'Content-Type: application/json' --data "$data"); fi
  printf '%-7s %-75s ' "$method" "$path"
  curl -sS -o /dev/null -w '%{http_code}\n' -X "$method" "${opts[@]}" "$base$path"
}

exercise() {
  local token=${1:-} slack=${2:-$missing} teams=${3:-$missing}
  request GET "$prefix" "$token"
  request GET "$prefix/slack" "$token"
  request GET "$prefix/slack/install?slug=shadow-alerts" "$token"
  request GET "$prefix/slack/reinstall?id=$slack" "$token"
  request GET "$prefix/slack/$slack" "$token"
  request GET "$prefix/slack/$slack/channels" "$token"
  request PATCH "$prefix/slack/$slack" "$token" '{}'
  request GET "$prefix/slack/$slack" "$token"
  request GET "$prefix/microsoft-teams/client-id" "$token"
  request GET "$prefix/microsoft-teams" "$token"
  request POST "$prefix/microsoft-teams" "$token" '{}'
  request GET "$prefix/microsoft-teams/$teams" "$token"
  request POST "$prefix/microsoft-teams/$teams/installation-status" "$token"
  request PATCH "$prefix/microsoft-teams/$teams" "$token" '{}'
  request GET "$prefix/microsoft-teams/$teams/teams" "$token"
  request GET "$prefix/microsoft-teams/$teams" "$token"
  request DELETE "$prefix/slack/$slack" "$token"
  request GET "$prefix/slack/$slack" "$token"
  request DELETE "$prefix/microsoft-teams/$teams" "$token"
  request GET "$prefix/microsoft-teams/$teams" "$token"
}

exercise
if [[ -n ${WORKFLOW_JWT:-} ]]; then exercise "$WORKFLOW_JWT" "$slack_id" "$teams_id"; fi
if [[ -n ${WORKFLOW_WRONG_ACTOR_JWT:-} ]]; then exercise "$WORKFLOW_WRONG_ACTOR_JWT" "$slack_id" "$teams_id"; fi
request GET "$prefix/slack/oauth_redirect"
for callback in interactions commands; do
  printf 'POST    %-75s ' "$prefix/slack/$callback"
  curl -sS -o /dev/null -w '%{http_code}\n' --data '' "$base$prefix/slack/$callback"
done
request POST "$prefix/microsoft-teams/message-endpoint" '' '{}'

SHADOW_URL="$base" ALERT_JWT="${ALERT_JWT:-${WORKFLOW_JWT:-}}" \
  ALERT_WRONG_ACTOR_JWT="${ALERT_WRONG_ACTOR_JWT:-${WORKFLOW_WRONG_ACTOR_JWT:-}}" ALERT_SLACK_ID="${ALERT_SLACK_ID:-$slack_id}" \
  bash "$domains/alerting/testing/parity.sh"
SHADOW_URL="$base" REMINDER_JWT="${REMINDER_JWT:-${WORKFLOW_JWT:-}}" \
  REMINDER_WRONG_ACTOR_JWT="${REMINDER_WRONG_ACTOR_JWT:-${WORKFLOW_WRONG_ACTOR_JWT:-}}" \
  bash "$domains/reminder/testing/parity.sh"

request GET "$ai"
request PUT "$ai" '' '{"connectionId":null,"model":null}'
ai_wrong_actor=${AI_WRONG_ACTOR_JWT:-${WORKFLOW_WRONG_ACTOR_JWT:-}}
if [[ -n $ai_wrong_actor ]]; then
  request GET "$ai" "$ai_wrong_actor"
  request PUT "$ai" "$ai_wrong_actor" '{"connectionId":null,"model":null}'
fi
ai_token=${AI_JWT:-${WORKFLOW_JWT:-}}
if [[ -n $ai_token ]]; then
  request GET "$ai" "$ai_token"
  request PUT "$ai" "$ai_token" '{}'
  if [[ -n ${AI_CONFIG_JSON:-} ]]; then
    request PUT "$ai" "$ai_token" "$AI_CONFIG_JSON"
    request GET "$ai" "$ai_token"
  fi
fi
