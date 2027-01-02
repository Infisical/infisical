#!/usr/bin/env bash
set -euo pipefail
: "${PARITY_TOKEN:?set a token with edit and read permissions in a disposable project}"
: "${PARITY_PROJECT_SLUG:?set a project slug with legacy additional privileges enabled}"
: "${PARITY_IDENTITY_ID:?set an identity with direct project membership}"
python3 - <<'PY'
import datetime
import json
import os
import uuid
from urllib.error import HTTPError
from urllib.parse import urlencode
from urllib.request import Request, urlopen

root = "http://127.0.0.1:8080/api/v1/additional-privilege/identity"
target = {"projectSlug": os.environ["PARITY_PROJECT_SLUG"], "identityId": os.environ["PARITY_IDENTITY_ID"]}
query = "?" + urlencode(target)
slug = "parity-" + uuid.uuid4().hex
rules = [{"action": "read", "subject": "secrets"}]


def request(method, path, status, body=None, authenticated=True):
    headers = {"Content-Type": "application/json"}
    if authenticated:
        headers["Authorization"] = "Bearer " + os.environ["PARITY_TOKEN"]
    req = Request(root + path, None if body is None else json.dumps(body).encode(), headers, method=method)
    try:
        response = urlopen(req, timeout=10)
    except HTTPError as error:
        response = error
    with response:
        assert response.code == status, (method, path, status, response.code)


request("GET", "/" + query, 401, authenticated=False)
request("GET", "/" + query, 200)
request("POST", "/permanent", 401, target)
request("GET", "/" + slug + query, 404)
request("POST", "/permanent", 200, {**target, "slug": slug, "permissions": rules})
request("POST", "/permanent", 400, {**target, "slug": slug, "permissions": rules})
request("GET", "/" + slug + query, 200)
request("PATCH", "/", 200, {**target, "privilegeSlug": slug, "privilegeDetails": {"permissions": []}})
request("GET", "/" + slug + query, 200)
request("DELETE", "/", 200, {**target, "privilegeSlug": slug})
request("GET", "/" + slug + query, 404)

start = datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")
temporary = {**target, "slug": slug, "permissions": rules, "temporaryMode": "relative",
             "temporaryAccessStartTime": start}
request("POST", "/temporary", 422, {**temporary, "temporaryRange": "-1h"})
request("POST", "/temporary", 200, {**temporary, "temporaryRange": "1h"})
request("GET", "/" + slug + query, 200)
request("DELETE", "/", 200, {**target, "privilegeSlug": slug})
request("GET", "/" + query, 200)
print("Identity privilege scenarios sent; inspect .shadow/diffs.jsonl for parity")
PY
