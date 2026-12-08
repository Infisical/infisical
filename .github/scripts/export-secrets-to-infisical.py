#!/usr/bin/env python3
"""Export GitHub Actions secrets into Infisical using GitHub OIDC authentication.

Reads secrets from the ALL_SECRETS environment variable (populated via GitHub
Actions `${{ toJSON(secrets) }}`), authenticates to Infisical with the runner's
OIDC JWT, ensures target folders exist, and upserts secrets in batches.

Modes:
  - repo: Splits secrets into `/global` (keys listed in GLOBAL_SECRET_NAMES)
    and `/<repo>` (all remaining repo-level secrets).
  - env: Filters strictly to keys listed in ENV_SECRET_KEYS and pushes them
    into `/<repo>/environments/<gh_environment>`.

Secret values, OIDC JWTs, and Infisical access tokens are never printed.
"""

import argparse
import json
import os
import re
import urllib.error
import urllib.parse
import urllib.request

BATCH_SIZE = 50


def sanitize_folder_name(name: str) -> str:
    cleaned = re.sub(r"[^A-Za-z0-9_-]", "-", name).strip("-")
    if not cleaned:
        raise ValueError(f"Cannot derive valid Infisical folder name from {name!r}")
    return cleaned


def http_json(method: str, url: str, headers: dict, payload=None):
    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            body = resp.read().decode("utf-8")
            return resp.status, (json.loads(body) if body else {})
    except urllib.error.HTTPError as exc:
        err_body = exc.read().decode("utf-8", errors="replace")
        return exc.code, err_body


def get_github_oidc_jwt(audience: str) -> str:
    req_url = os.environ.get("ACTIONS_ID_TOKEN_REQUEST_URL", "").strip()
    req_token = os.environ.get("ACTIONS_ID_TOKEN_REQUEST_TOKEN", "").strip()
    if not req_url or not req_token:
        raise RuntimeError(
            "GitHub OIDC environment variables are missing. Ensure 'id-token: write' permission is set."
        )
    if audience:
        sep = "&" if "?" in req_url else "?"
        req_url = f"{req_url}{sep}audience={urllib.parse.quote(audience, safe='')}"

    status, body = http_json(
        "GET",
        req_url,
        headers={
            "Authorization": f"Bearer {req_token}",
            "Accept": "application/json",
        },
    )
    if status != 200 or not isinstance(body, dict) or not body.get("value"):
        raise RuntimeError(f"Failed to fetch GitHub OIDC JWT (HTTP {status})")
    return body["value"]


def login_infisical_oidc(base_url: str, identity_id: str, oidc_jwt: str, org_slug: str) -> str:
    payload = {
        "identityId": identity_id,
        "jwt": oidc_jwt,
    }
    if org_slug:
        payload["organizationSlug"] = org_slug

    status, body = http_json(
        "POST",
        f"{base_url}/api/v1/auth/oidc-auth/login",
        headers={"Content-Type": "application/json"},
        payload=payload,
    )
    if status != 200 or not isinstance(body, dict) or not body.get("accessToken"):
        raise RuntimeError(f"Infisical OIDC login failed (HTTP {status}): {body}")
    return body["accessToken"]


def ensure_folder_path(
    base_url: str,
    token: str,
    project_id: str,
    environment: str,
    secret_path: str,
) -> None:
    segments = [seg for seg in secret_path.strip("/").split("/") if seg]
    parent = "/"
    headers = {
        "Authorization": f"Bearer {token}",
        "Content-Type": "application/json",
    }
    for seg in segments:
        status, body = http_json(
            "POST",
            f"{base_url}/api/v2/folders",
            headers=headers,
            payload={
                "projectId": project_id,
                "environment": environment,
                "name": seg,
                "path": parent,
            },
        )
        full_path = f"{parent.rstrip('/')}/{seg}"
        if status == 200:
            print(f"Created folder {full_path}")
        elif status == 400 and "already exists" in str(body).lower():
            print(f"Folder {full_path} already exists")
        else:
            raise RuntimeError(f"Failed creating folder {full_path} (HTTP {status}): {body}")
        parent = full_path


def upsert_secrets(
    base_url: str,
    token: str,
    project_id: str,
    environment: str,
    secret_path: str,
    secrets_map: dict,
) -> None:
    keys = sorted(secrets_map.keys())
    if not keys:
        print(f"No secrets to push to {secret_path}")
        return

    ensure_folder_path(base_url, token, project_id, environment, secret_path)

    headers = {
        "Authorization": f"Bearer {token}",
        "Content-Type": "application/json",
    }
    total_upserted = 0
    for i in range(0, len(keys), BATCH_SIZE):
        batch_keys = keys[i : i + BATCH_SIZE]
        batch_payload = {
            "projectId": project_id,
            "environment": environment,
            "secretPath": secret_path,
            "mode": "upsert",
            "secrets": [
                {
                    "secretKey": k,
                    "secretValue": str(secrets_map[k]),
                }
                for k in batch_keys
            ],
        }
        status, body = http_json(
            "PATCH",
            f"{base_url}/api/v4/secrets/batch",
            headers=headers,
            payload=batch_payload,
        )
        if status != 200:
            raise RuntimeError(
                f"Failed upserting secrets into {secret_path} (HTTP {status}): {body}"
            )
        if isinstance(body, dict) and "approval" in body:
            print(f"Submitted approval request for {len(batch_keys)} secret(s) in {secret_path}")
        else:
            count = len(body.get("secrets", [])) if isinstance(body, dict) else len(batch_keys)
            total_upserted += count
            print(f"Upserted batch of {count} secret(s) into {secret_path}")

    print(f"Done pushing {total_upserted} secret(s) into {secret_path}")


def authenticate() -> tuple[str, str, str, str]:
    base_url = os.environ["INFISICAL_URL"].rstrip("/")
    identity_id = os.environ["INFISICAL_IDENTITY_ID"].strip()
    project_id = os.environ["INFISICAL_PROJECT_ID"].strip()
    environment = os.environ["INFISICAL_ENVIRONMENT"].strip()
    org_slug = os.environ.get("INFISICAL_ORGANIZATION_SLUG", "").strip()
    audience = os.environ.get("OIDC_AUDIENCE", "").strip()

    oidc_jwt = get_github_oidc_jwt(audience)
    access_token = login_infisical_oidc(base_url, identity_id, oidc_jwt, org_slug)
    return base_url, access_token, project_id, environment


def export_repo_and_global(raw_secrets: dict, dry_run: bool) -> None:
    filtered = {
        k: v
        for k, v in raw_secrets.items()
        if k.lower() != "github_token" and v is not None
    }

    global_keys = {
        name.strip()
        for name in os.environ.get("GLOBAL_SECRET_NAMES", "").split(",")
        if name.strip()
    }
    export_global = os.environ.get("EXPORT_GLOBAL_SECRETS", "true").lower() == "true"

    repo_folder = "/" + sanitize_folder_name(os.environ["REPO_NAME"])
    global_folder = "/global"

    global_secrets = {k: v for k, v in filtered.items() if k in global_keys}
    repo_secrets = {k: v for k, v in filtered.items() if k not in global_keys}

    print(f"Dry run: {dry_run}")
    print(f"Target Infisical environment: {os.environ['INFISICAL_ENVIRONMENT']}")
    if export_global:
        print(
            f"Global secrets -> {global_folder} ({len(global_secrets)}): "
            f"{', '.join(sorted(global_secrets)) or '(none)'}"
        )
    else:
        print(
            f"Skipping {len(global_secrets)} global secret(s) (export_global_secrets=false): "
            f"{', '.join(sorted(global_secrets)) or '(none)'}"
        )
    print(
        f"Repo secrets -> {repo_folder} ({len(repo_secrets)}): "
        f"{', '.join(sorted(repo_secrets)) or '(none)'}"
    )

    if dry_run:
        print("Dry run complete — no changes written to Infisical.")
        return

    base_url, access_token, project_id, environment = authenticate()

    if export_global and global_secrets:
        upsert_secrets(base_url, access_token, project_id, environment, global_folder, global_secrets)

    upsert_secrets(base_url, access_token, project_id, environment, repo_folder, repo_secrets)


def export_environment(raw_secrets: dict, dry_run: bool) -> None:
    wanted_keys = {
        k.strip()
        for k in os.environ.get("ENV_SECRET_KEYS", "").split(",")
        if k.strip()
    }
    env_secrets = {
        k: v
        for k, v in raw_secrets.items()
        if k in wanted_keys and v is not None
    }

    repo_segment = sanitize_folder_name(os.environ["REPO_NAME"])
    env_segment = sanitize_folder_name(os.environ["GH_ENVIRONMENT_NAME"])
    target_path = f"/{repo_segment}/environments/{env_segment}"

    print(f"Dry run: {dry_run}")
    print(
        f"Environment '{os.environ['GH_ENVIRONMENT_NAME']}' secrets -> {target_path} "
        f"({len(env_secrets)}): {', '.join(sorted(env_secrets)) or '(none)'}"
    )

    missing = sorted(wanted_keys - set(env_secrets.keys()))
    if missing:
        print(f"::warning::Expected environment secret(s) not present: {', '.join(missing)}")

    if dry_run:
        print("Dry run complete — no changes written to Infisical.")
        return

    base_url, access_token, project_id, environment = authenticate()
    upsert_secrets(base_url, access_token, project_id, environment, target_path, env_secrets)


def main() -> None:
    parser = argparse.ArgumentParser(description="Export GitHub Actions secrets to Infisical via OIDC")
    parser.add_argument("--mode", choices=["repo", "env"], required=True)
    args = parser.parse_args()

    raw_secrets = json.loads(os.environ.get("ALL_SECRETS", "{}"))
    dry_run = os.environ.get("DRY_RUN", "true").lower() == "true"

    if args.mode == "repo":
        export_repo_and_global(raw_secrets, dry_run)
    else:
        export_environment(raw_secrets, dry_run)


if __name__ == "__main__":
    main()
