#!/usr/bin/env bash
# Run against local shadowdiff. For write scenarios, supply a throwaway project's
# ID, two disposable groups, an org identity and an org-admin token valid on both
# sides (or mapped by the proxy). The second group is deleted.
set -euo pipefail
root=$(git -C "$(dirname "$0")" rev-parse --show-toplevel)
out=${1:-"$root/.shadow"}
mkdir -p "$out"
curl -fsS http://127.0.0.1:4100/api/docs/json -o "$out/ts.json"
curl -fsS http://127.0.0.1:4200/api/docs/json -o "$out/go.json"
python3 "$root/backend-go/port/routediff.py" "$out/ts.json" "$out/go.json" --out "$out/route-coverage.md"

python3 - "$out" <<'PY'
import json
import os
from pathlib import Path
import re
import sys
from urllib.error import HTTPError
from urllib.parse import urlencode
from urllib.request import Request, urlopen

out = Path(sys.argv[1])
base = "http://127.0.0.1:8080"
dummy = "00000000-0000-4000-8000-000000000001"
methods = {"get", "post", "patch", "delete", "put"}

def owned(path):
    if any(path == p or path.startswith(p + "/") for p in (
        "/api/v1/groups", "/api/v1/organization/available-groups",
        "/api/v1/organization/identity-memberships", "/api/v1/organizations/memberships/groups",
        "/api/v1/additional-privilege/identity",
    )):
        return True
    return bool(re.match(
        r"^/api/(v1/(projects|workspace)|v2/workspace)/"
        r"(identity-memberships/|\{[^}]+\}/"
        r"(memberships|groups|identity-memberships|leave|user/\{[^}]+\}/membership|"
        r"users/\{[^}]+\}/secret-folder-access|secret-folder-access/users)(/|$))",
        path,
    ))

def request(method, path, body=None, token=None):
    headers = {}
    if body is not None:
        headers["Content-Type"] = "application/json"
    if token:
        headers["Authorization"] = "Bearer " + token
    req = Request(base + path, json.dumps(body).encode() if body is not None else None,
                  headers=headers, method=method.upper())
    try:
        with urlopen(req, timeout=10) as response:
            return response.status
    except HTTPError as error:
        error.close()
        return error.code

spec = json.loads((out / "ts.json").read_text())
bad = []
probed = 0
for path, operations in spec["paths"].items():
    if not owned(path):
        continue
    concrete = re.sub(r"\{[^}]+\}", dummy, path)
    for method in operations.keys() & methods:
        status = request(method, concrete, {} if method in {"post", "patch", "put"} else None)
        if status not in {400, 401, 403, 404, 422}:
            bad.append(f"{method.upper()} {path}: unexpected rejection status {status}")
        probed += 1
print(f"Sent {probed} unauthenticated membership/group operations through shadowdiff")

keys = ("PARITY_TOKEN", "PARITY_PROJECT_ID", "PARITY_GROUP_ID", "PARITY_IDENTITY_ID", "PARITY_DELETE_GROUP_ID")
if all(os.environ.get(key) for key in keys):
    token, project, group, identity, disposable = (os.environ[key] for key in keys)
    if group == disposable:
        sys.exit("PARITY_DELETE_GROUP_ID must be a separate disposable group")

    def expect(method, path, expected, body=None):
        status = request(method, path, body, token)
        if status not in expected:
            bad.append(f"{method.upper()} {path}: got {status}, expected {sorted(expected)}")

    for prefix in (f"/api/v1/projects/{project}/groups", f"/api/v2/workspace/{project}/groups",
                   f"/api/v1/projects/{project}/memberships/groups"):
        item = f"{prefix}/{group}"
        expect("post", item, {200}, {"role": "member"})
        expect("post", item, {400}, {"role": "member"})
        expect("get", item, {200})
        expect("patch", item, {200}, {"roles": [{"role": "viewer", "isTemporary": False}]})
        expect("get", item, {200})
        expect("delete", item, {200})
        expect("delete", item, {400})
        expect("get", prefix, {200})

    identities = f"/api/v1/groups/{group}/machine-identities"
    expect("post", f"{identities}/{identity}", {200})
    expect("get", identities, {200})
    expect("delete", f"{identities}/{identity}", {200})
    expect("delete", f"{identities}/{identity}", {403})
    expect("get", identities, {200})
    expect("delete", f"/api/v1/groups/{disposable}", {200})
    expect("delete", f"/api/v1/groups/{disposable}", {404})
    expect("get", "/api/v1/organization/available-groups", {200})
else:
    bad.append("Authenticated Task 1 scenarios skipped; set " + ", ".join(keys))

folder_keys = ("PARITY_TOKEN", "PARITY_PROJECT_ID", "PARITY_FOLDER_ENVIRONMENT", "PARITY_FOLDER_PATH",
               "PARITY_FOLDER_USER_ID", "PARITY_FOLDER_MEMBERSHIP_ID", "PARITY_FOLDER_IDENTITY_ID")
if all(os.environ.get(key) for key in folder_keys):
    token, project, environment, folder, user, membership, identity = (os.environ[key] for key in folder_keys)
    project_url = f"/api/v1/projects/{project}"
    location = dict(environmentSlug=environment, secretPath=folder)
    query = urlencode(location)
    for actor_path, roster, audit_path in (
        (f"/users/{user}", "/secret-folder-access/users", f"/memberships/{membership}/permissions/audit"),
        (f"/memberships/identities/{identity}", "/memberships/secret-folder-access/identities",
         f"/memberships/identities/{identity}/permissions/audit"),
    ):
        item = project_url + actor_path + "/secret-folder-access"
        expect_task5 = (
            ("get", item, 200, None),
            ("get", project_url + roster + "?" + query, 200, None),
            ("post", item, 200, dict(location, permission="read")),
            ("post", item, 400, dict(location, permission="read")),
            ("patch", item, 422, location),
            ("get", item, 200, None),
            ("patch", item, 200, dict(location, permission="manage")),
            ("get", project_url + audit_path, 200, None),
            ("get", project_url + audit_path + "?includeFolderPermissions=false", 200, None),
            ("get", project_url + roster + "?" + query, 200, None),
            ("delete", item, 200, location),
            ("delete", item, 404, location),
            ("get", item, 200, None),
        )
        for method, path, expected, body in expect_task5:
            status = request(method, path, body, token)
            if status != expected:
                bad.append(f"{method.upper()} {path}: got {status}, expected {expected}")
else:
    bad.append("Authenticated Task 5 scenarios skipped; set " + ", ".join(folder_keys))

with urlopen(base + "/__shadow/summary", timeout=10) as response:
    summary = json.load(response)
(out / "memberships-groups-summary.json").write_text(json.dumps(summary, indent=2) + "\n")
for failure in bad:
    print(failure, file=sys.stderr)
sys.exit(bool(bad))
PY
