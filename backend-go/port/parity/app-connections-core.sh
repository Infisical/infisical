#!/usr/bin/env bash
set -euo pipefail

python3 - "${1:-.shadow/ts.json}" <<'PY'
import collections
import http.client
import json
import os
import re
import sys
import uuid
from urllib.parse import urlencode, urlsplit

base = urlsplit(os.environ.get("SHADOW_URL", "http://127.0.0.1:8080"))
token = os.environ.get("SHADOW_USER_TOKEN")
identity_token = os.environ.get("SHADOW_IDENTITY_TOKEN")
missing = "7e17d6f0-8f31-44ba-8793-a8a20f9fbb77"
apps = "/api/v1/github-apps"
connections = "/api/v1/app-connections"
only_providers = set(os.environ.get("SHADOW_APP_CONNECTION_PROVIDERS", "").split())
methods = {"get", "post", "put", "patch", "delete", "head", "options"}
statuses = collections.Counter()

def request(method, path, *, auth=None, body=None):
    headers = {}
    if auth:
        headers["Authorization"] = "Bearer " + auth
    if body is not None:
        headers["Content-Type"] = "application/json"
        body = json.dumps(body)
    connection = http.client.HTTPConnection(base.hostname, base.port, timeout=30)
    try:
        connection.request(method, path, body=body, headers=headers)
        response = connection.getresponse()
        payload = response.read()
        statuses[response.status] += 1
        return response.status, response.getheader("Location"), payload
    finally:
        connection.close()

def callback(**query):
    return apps + "/manifest/callback?" + urlencode(query)

# Run explicit callback probes first, before the route sweep consumes any rate-limit buckets.
if not only_providers:
    request("GET", apps + "/manifest/callback")
    request("GET", callback(code=" ", state=" "))
    request("GET", callback(code="invalid", state="invalid"))
    request("GET", apps + "/")

if token and not only_providers:
    request("GET", apps, auth=token)
    request("POST", apps + "/manifest/initiate", auth=token, body={})
    request("DELETE", apps + "/" + missing, auth=token)
    submission = {"name": "shadow-" + uuid.uuid4().hex, "installState": "shadow-test"}
    github_host = os.environ.get("SHADOW_GITHUB_HOST")
    if github_host:
        submission.update(githubHost=github_host, instanceType="server")
    status, _, payload = request("POST", apps + "/manifest/initiate", auth=token, body=submission)
    if status == 200:
        state = json.loads(payload)["state"]
        code = os.environ.get("SHADOW_GITHUB_MANIFEST_CODE")
        if github_host and code:
            status, location, _ = request("GET", callback(code=code, state=state))
            if status == 302 and location:
                from urllib.parse import parse_qs
                app_id = parse_qs(urlsplit(location).query)["gitHubAppId"][0]
                request("GET", apps, auth=token)
                request("GET", callback(code=code, state=state))
                request("DELETE", apps + "/" + app_id, auth=token)
        request("GET", apps, auth=token)
    for path in ("", "/options", "/anthropic", "/fireworks"):
        request("GET", connections + path, auth=token)
    for provider in ("anthropic", "devin", "fireworks"):
        request("POST", f"{connections}/{provider}", auth=token, body={})
        request("GET", f"{connections}/{provider}/{missing}", auth=token)
        request("POST", f"{connections}/{provider}/{missing}/rotate-credentials", auth=token)
elif not token:
    print("SHADOW_USER_TOKEN not set: authenticated scenarios skipped.", file=sys.stderr)

if identity_token and not only_providers:
    request("GET", apps, auth=identity_token)
    request("POST", apps + "/manifest/initiate", auth=identity_token, body={})
    request("DELETE", apps + "/" + missing, auth=identity_token)

# Include generated provider routes from TS rather than hand-maintaining the list.
with open(sys.argv[1]) as doc:
    paths = json.load(doc)["paths"]
for template, operations in paths.items():
    if not any(template == prefix or template.startswith(prefix + "/") for prefix in (apps, connections)):
        continue
    if only_providers and (
        not template.startswith(connections + "/") or template[len(connections) + 1:].split("/")[0] not in only_providers
    ):
        continue
    path = re.sub(r"{[^}]+}", missing, template)
    for method in operations:
        if method.lower() in methods:
            request(method.upper(), path, body={} if method.lower() in {"post", "put", "patch"} else None)

print("shadow requests by TS status:", dict(sorted(statuses.items())))
PY
