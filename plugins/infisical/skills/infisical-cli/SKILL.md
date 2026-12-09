---
name: infisical-cli
description: Use the Infisical CLI to authenticate, link a project, inject secrets into processes, list/get secrets, and export them. Covers infisical login, init, secrets-manager run, secrets, secrets get, and secrets export (plus legacy aliases). Prefer this for local development and CI secret injection. Not for SDK fetches in application code (infisical-sdk), deploying Infisical itself (infisical-self-host), or MCP server setup (infisical-mcp).
---

# Infisical CLI

Help users manage and inject secrets with the [Infisical CLI](https://infisical.com/docs/cli/overview). Prefer machine identities for CI and non-interactive use. Service tokens (`st.*`) and API keys are deprecated.

## Install

```bash
# macOS
brew install infisical/get-cli/infisical

# npm
npm install -g @infisical/cli

# Windows
winget install infisical
```

Verify:

```bash
infisical --version
```

Docs: https://infisical.com/docs/cli/install

## Authenticate

### Interactive (local development)

```bash
infisical login
infisical login status
```

For EU Cloud, dedicated, or self-hosted instances, select that instance during login (or set `INFISICAL_DOMAIN` / `--domain`).

### Machine identity (CI / headless)

```bash
# Optional for non-US Cloud
export INFISICAL_DOMAIN="https://your-domain.infisical.com"

export INFISICAL_TOKEN=$(infisical login \
  --method=universal-auth \
  --client-id=<identity-client-id> \
  --client-secret=<identity-client-secret> \
  --silent \
  --plain)
```

`--plain` prints only the token; `--silent` hides tips. The CLI reads `INFISICAL_TOKEN` for later commands.

Docs: https://infisical.com/docs/cli/usage

## Link a project

```bash
infisical init
# or non-interactive:
infisical init --project-id <project-id>
```

Writes `.infisical.yaml` in the current directory. Machine-identity commands that fetch secrets still need `--projectId` or `INFISICAL_PROJECT_ID` (they do not read the project from the config file the same way user logins do).

## Inject secrets into a process

Preferred command (also available as `infisical sm run`):

```bash
infisical secrets-manager run -- npm run dev

infisical secrets-manager run --env=prod --path=/shared --path=/backend -- node server.js

# CI
export INFISICAL_TOKEN=<access-token>
infisical secrets-manager run --projectId=<project-id> --env=prod -- npm start

# Restart on secret changes (local)
infisical secrets-manager run --watch -- npm run dev
```

Secrets become environment variables for the child process. Names like `PATH`, `HOME`, and `SHELL` are never injected.

## List and get secrets

```bash
infisical secrets-manager secrets
infisical secrets-manager secrets --env=prod --path=/backend --output=json

infisical secrets-manager secrets get DOMAIN PORT
API_KEY=$(infisical secrets-manager secrets get API_KEY --plain --silent)
```

`sm` is an alias for `secrets-manager`.

## Export secrets to a file format

```bash
infisical secrets-manager secrets export --format=dotenv
infisical secrets-manager secrets export --env=prod --format=json --output-file=secrets.json
```

Legacy `infisical export` still works and maps to the same command.

## Common flags

| Flag | Purpose |
|------|---------|
| `--env` / `-e` | Environment slug (default `dev`, or `INFISICAL_ENVIRONMENT`) |
| `--path` | Folder path (default `/`) |
| `--projectId` | Project ID (required with machine identity for run/secrets/export) |
| `--token` | Access token override |
| `--output` / `-o` | `json`, `yaml`, or `dotenv` for list/get |

## References

- CLI quickstart: https://infisical.com/docs/cli/usage
- Command reference: https://infisical.com/docs/cli/reference
- Universal Auth: https://infisical.com/docs/documentation/platform/identities/universal-auth
