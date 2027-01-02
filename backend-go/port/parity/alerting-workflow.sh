#!/usr/bin/env bash
set -euo pipefail

base=${SHADOW_URL:-http://127.0.0.1:8080}
prefix=/api/v1/workflow-integrations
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
request GET "$prefix/slack/oauth_redirect"
for callback in interactions commands; do
  printf 'POST    %-75s ' "$prefix/slack/$callback"
  curl -sS -o /dev/null -w '%{http_code}\n' --data '' "$base$prefix/slack/$callback"
done
request POST "$prefix/microsoft-teams/message-endpoint" '' '{}'
