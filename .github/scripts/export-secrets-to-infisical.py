#!/usr/bin/env python3
"""Push all GitHub Actions secrets in ALL_SECRETS to an Infisical path/env via OIDC."""

import json
import os
import urllib.error
import urllib.parse
import urllib.request

BATCH_SIZE = 50


def request_json(method, url, headers, payload=None):
    data = json.dumps(payload).encode() if payload is not None else None
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            body = resp.read().decode()
            return resp.status, (json.loads(body) if body else {})
    except urllib.error.HTTPError as exc:
        return exc.code, exc.read().decode(errors="replace")


def main():
    raw = json.loads(os.environ.get("ALL_SECRETS", "{}"))
    secrets = {k: str(v) for k, v in raw.items() if k.lower() != "github_token" and v is not None}

    base_url = os.environ["INFISICAL_URL"].rstrip("/")
    identity_id = os.environ["INFISICAL_IDENTITY_ID"].strip()
    project_id = os.environ["INFISICAL_PROJECT_ID"].strip()
    environment = os.environ["INFISICAL_ENVIRONMENT"].strip()
    secret_path = "/" + os.environ.get("SECRET_PATH", "/").strip("/")
    audience = os.environ.get("OIDC_AUDIENCE", "").strip()
    dry_run = os.environ.get("DRY_RUN", "true").lower() == "true"

    keys = sorted(secrets)
    print(f"Target: env={environment} path={secret_path} ({len(keys)} secrets, dry_run={dry_run})")
    print("Keys:", ", ".join(keys) or "(none)")
    if dry_run or not keys:
        return

    # 1. Fetch GitHub OIDC JWT
    oidc_url = os.environ["ACTIONS_ID_TOKEN_REQUEST_URL"]
    if audience:
        sep = "&" if "?" in oidc_url else "?"
        oidc_url = f"{oidc_url}{sep}audience={urllib.parse.quote(audience, safe='')}"
    status, oidc_resp = request_json(
        "GET",
        oidc_url,
        {"Authorization": f"Bearer {os.environ['ACTIONS_ID_TOKEN_REQUEST_TOKEN']}"},
    )
    if status != 200 or "value" not in oidc_resp:
        raise RuntimeError(f"Failed to get GitHub OIDC token (HTTP {status})")

    # 2. Exchange JWT for an Infisical access token
    status, login_resp = request_json(
        "POST",
        f"{base_url}/api/v1/auth/oidc-auth/login",
        {"Content-Type": "application/json"},
        {"identityId": identity_id, "jwt": oidc_resp["value"]},
    )
    if status != 200 or "accessToken" not in login_resp:
        raise RuntimeError(f"Infisical OIDC login failed (HTTP {status}): {login_resp}")

    headers = {
        "Authorization": f"Bearer {login_resp['accessToken']}",
        "Content-Type": "application/json",
    }

    # 3. Ensure target folder path exists
    parent = "/"
    for seg in [s for s in secret_path.strip("/").split("/") if s]:
        status, body = request_json(
            "POST",
            f"{base_url}/api/v2/folders",
            headers,
            {"projectId": project_id, "environment": environment, "name": seg, "path": parent},
        )
        if status != 200 and not (status == 400 and "already exists" in str(body).lower()):
            raise RuntimeError(f"Failed creating folder {parent.rstrip('/')}/{seg} (HTTP {status}): {body}")
        parent = f"{parent.rstrip('/')}/{seg}"

    # 4. Upsert all secrets in batches
    for i in range(0, len(keys), BATCH_SIZE):
        batch = [{"secretKey": k, "secretValue": secrets[k]} for k in keys[i : i + BATCH_SIZE]]
        status, body = request_json(
            "PATCH",
            f"{base_url}/api/v4/secrets/batch",
            headers,
            {
                "projectId": project_id,
                "environment": environment,
                "secretPath": secret_path,
                "mode": "upsert",
                "secrets": batch,
            },
        )
        if status != 200:
            raise RuntimeError(f"Failed upserting secrets (HTTP {status}): {body}")
        print(f"Upserted {len(batch)} secret(s) into {secret_path}")


if __name__ == "__main__":
    main()
