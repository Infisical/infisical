---
name: infisical-mcp
description: Configure and use Infisical MCP servers with AI agents. Covers the official npm package @infisical/mcp (stdio via npx, machine-identity env vars, tool allowlists) and the hosted Infisical instance MCP / docs MCP URLs. Use when connecting Claude, Codex, VS Code, or other MCP clients to Infisical. Not for CLI or SDK secret workflows (infisical-cli / infisical-sdk) or deploying Infisical (infisical-self-host).
---

# Infisical MCP

There are related MCP options:

1. **Official API MCP package** — `@infisical/mcp` (npm), from [Infisical/infisical-mcp-server](https://github.com/Infisical/infisical-mcp-server). Runs over stdio with machine-identity credentials and can list/create/update secrets and projects.
2. **Hosted instance MCP** — OAuth-style remote server on your Infisical instance (`/api/mcp`), acting as the signed-in user.
3. **Docs MCP** — read-only documentation search at `https://infisical.com/docs/mcp` (no auth).

## Official package: `@infisical/mcp`

Verified on the npm registry as **Official Infisical MCP Server**. Run:

```bash
npx -y @infisical/mcp@0.1.0
```

### Environment variables

| Variable | Required | Notes |
|----------|----------|--------|
| `INFISICAL_AUTH_METHOD` | No | `universal-auth` (default) or `access-token` |
| `INFISICAL_UNIVERSAL_AUTH_CLIENT_ID` | Yes for universal-auth | Machine identity Universal Auth client ID |
| `INFISICAL_UNIVERSAL_AUTH_CLIENT_SECRET` | Yes for universal-auth | Machine identity Universal Auth client secret |
| `INFISICAL_TOKEN` | Yes for access-token | Personal or machine identity access token |
| `INFISICAL_HOST_URL` | No | Default `https://app.infisical.com`; set for EU/self-hosted |
| `INFISICAL_ENABLED_TOOLS` | No | Comma-separated allowlist, or `all` |
| `INFISICAL_MASK_SECRET_VALUES` | No | `true` to mask secret values in responses |
| `INFISICAL_AUDIT_LOG` | No | Default `true`; set `false` to disable per-call stderr audit lines |

### Client config (Universal Auth)

```json
{
  "mcpServers": {
    "infisical": {
      "command": "npx",
      "args": ["-y", "@infisical/mcp@0.1.0"],
      "env": {
        "INFISICAL_HOST_URL": "https://app.infisical.com",
        "INFISICAL_UNIVERSAL_AUTH_CLIENT_ID": "<machine-identity-universal-auth-client-id>",
        "INFISICAL_UNIVERSAL_AUTH_CLIENT_SECRET": "<machine-identity-universal-auth-client-secret>"
      }
    }
  }
}
```

### Access token auth

```json
{
  "mcpServers": {
    "infisical": {
      "command": "npx",
      "args": ["-y", "@infisical/mcp@0.1.0"],
      "env": {
        "INFISICAL_HOST_URL": "https://app.infisical.com",
        "INFISICAL_AUTH_METHOD": "access-token",
        "INFISICAL_TOKEN": "<your-access-token>"
      }
    }
  }
}
```

### Hardening (recommended)

```json
"env": {
  "INFISICAL_UNIVERSAL_AUTH_CLIENT_ID": "<client-id>",
  "INFISICAL_UNIVERSAL_AUTH_CLIENT_SECRET": "<client-secret>",
  "INFISICAL_ENABLED_TOOLS": "list-projects,list-secrets,get-secret,list-folders",
  "INFISICAL_MASK_SECRET_VALUES": "true"
}
```

Tools include: `create-secret`, `delete-secret`, `update-secret`, `list-secrets`, `get-secret`, `create-project`, `create-environment`, `create-folder`, `list-folders`, `invite-members-to-project`, `list-projects`.

Prefer a narrowly scoped machine identity.

This plugin ships a template at `plugins/infisical/.mcp.json` using env-var placeholders and a pinned package (`@infisical/mcp@0.1.0`). Bump that pin (and the examples above) when you intentionally adopt a newer reviewed release.

Package README: https://github.com/Infisical/infisical-mcp-server

## Hosted instance MCP (user OAuth)

| Instance | URL |
|----------|-----|
| Infisical Cloud (US) | `https://app.infisical.com/api/mcp` |
| Infisical Cloud (EU) | `https://eu.infisical.com/api/mcp` |
| Self-hosted | `<SITE_URL>/api/mcp` (or `MCP_SERVER_URL` if set) |

Claude Code example:

```bash
claude mcp add --transport http infisical https://app.infisical.com/api/mcp
```

Then authenticate via `/mcp` in the client. Docs: https://infisical.com/docs/documentation/platform/mcp-server

## Docs MCP

```bash
claude mcp add --transport http Infisical https://infisical.com/docs/mcp
```

Or point any MCP client at `https://infisical.com/docs/mcp`. Docs: https://infisical.com/docs/ai/model-context-protocol
