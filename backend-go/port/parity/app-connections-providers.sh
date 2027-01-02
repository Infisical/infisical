#!/usr/bin/env bash
set -euo pipefail

# Optional ORG_TOKEN and WRONG_ACTOR_TOKEN are TS-issued tokens; bootstrap through
# shadowdiff first so it can translate them to their matching Go tokens.
root=$(git -C "$(dirname "$0")" rev-parse --show-toplevel)
shadow=${SHADOW_URL:-http://127.0.0.1:8080}
spec=${TS_SPEC_URL:-http://127.0.0.1:4100/api/docs/json}
missing=00000000-0000-4000-8000-000000000001
providers="$root/backend-go/internal/domain/platform/appconnproviders"

request() {
  local token=$1 method=$2 path=$3
  local -a extra=()
  if [[ -n "$token" ]]; then extra+=(-H "Authorization: Bearer $token"); fi
  if [[ "$method" == POST || "$method" == PATCH ]]; then
    extra+=(-H 'Content-Type: application/json' --data-binary '{}')
  fi
  curl -sS -o /dev/null -X "$method" "${extra[@]}" "$shadow$path"
}

routes=$(curl -fsS "$spec" | python3 -c '
import json, pathlib, re, sys
base = pathlib.Path(sys.argv[1])
apps = dict(re.findall(r"(App\w+)\s+App = \"([^\"]+)\"", (base/"models/app.go").read_text()))
owned = {apps[name] for name in re.findall(r"\{models\.(App\w+),", (base/"service/registry.go").read_text())}
if sys.argv[3] == "1":
    scope = (base/"service/registry.go").read_text().split("func requireSupportedProvider", 1)[1].split("default:", 1)[0]
    owned &= {apps[name] for name in re.findall(r"models\.(App\w+)", scope)}
for path, operations in json.load(sys.stdin)["paths"].items():
    match = re.match(r"/api/v1/app-connections/([^/]+)", path)
    if not match or match[1] not in owned:
        continue
    path = path.replace("{connectionName}", "missing-shadow-connection")
    path = re.sub(r"\{[^}]+\}", sys.argv[2], path)
    for method in operations:
        if method in {"get", "post", "patch", "delete", "put"}:
            print(method.upper(), path)
' "$providers" "$missing" "${KEPT_ONLY:-0}")

if [[ -z "$routes" ]]; then
  printf 'No provider routes found in %s\n' "$spec" >&2
  exit 1
fi

while read -r method path; do
  request "" "$method" "$path"
  if [[ -n "${ORG_TOKEN:-}" ]]; then request "$ORG_TOKEN" "$method" "$path"; fi
  if [[ -n "${WRONG_ACTOR_TOKEN:-}" ]]; then request "$WRONG_ACTOR_TOKEN" "$method" "$path"; fi
done <<< "$routes"

curl -fsS "$shadow/__shadow/summary"
