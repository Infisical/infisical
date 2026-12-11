---
name: infisical-sdk
description: Fetch and manage Infisical secrets from application code with official SDKs (Node.js, Python, Go, and others). Covers machine-identity login, listSecrets/getSecret, and when to prefer CLI injection or the Infisical Agent instead. Not for CLI-only workflows (infisical-cli), deploying Infisical (infisical-self-host), or MCP configuration (infisical-mcp).
---

# Infisical SDKs

Use an SDK when the app must read secrets at runtime (for example mid-request). If the app only needs env vars or files at startup, prefer:

- `infisical secrets-manager run -- <command>` (CLI injection)
- [Infisical Agent](https://infisical.com/docs/integrations/platforms/infisical-agent) (files)
- [Kubernetes Operator](https://infisical.com/docs/integrations/platforms/kubernetes/overview)

Overview: https://infisical.com/docs/sdks/overview

## Packages

| Language | Package |
|----------|---------|
| Node.js | `@infisical/sdk` (Node.js 20+) |
| Python | `infisicalsdk` |
| Go | `github.com/infisical/go-sdk` |
| .NET | `Infisical.Sdk` |
| Java | `com.infisical:sdk` |
| Ruby | `infisical-sdk` (`require "infisical"`) |
| PHP | `infisical/php-sdk` |
| Rust | `infisical` |
| C++ | `infisical-cpp-sdk` |
| Perl | `Infisical::SDK` |

Authenticate as a [machine identity](https://infisical.com/docs/documentation/platform/identities/machine-identities). Prefer platform-native auth (AWS, Kubernetes, OIDC) when available; otherwise Universal Auth (client ID + client secret).

## Node.js example

Install:

```bash
npm install @infisical/sdk
```

Create a client and log in with Universal Auth (from Infisical docs):

```typescript
import { InfisicalSDK } from "@infisical/sdk";

// US Cloud can omit siteUrl (defaults to https://app.infisical.com)
const client = new InfisicalSDK({
  // siteUrl: "https://eu.infisical.com", // EU Cloud
  // siteUrl: "<your-instance-url>",       // self-hosted
});

await client.auth().universalAuth.login({
  clientId: process.env.INFISICAL_UNIVERSAL_AUTH_CLIENT_ID!,
  clientSecret: process.env.INFISICAL_UNIVERSAL_AUTH_CLIENT_SECRET!,
});
```

List and read secrets:

```typescript
const { secrets } = await client.secrets().listSecrets({
  projectId: "<project-id>",
  environment: "dev",
});

for (const secret of secrets) {
  console.log(secret.secretKey, secret.secretValue);
}

const secret = await client.secrets().getSecret({
  secretName: "DATABASE_URL",
  projectId: "<project-id>",
  environment: "dev",
});

// Inject into process.env without changing app code that already reads env vars
await client.secrets().listSecrets({
  projectId: "<project-id>",
  environment: "dev",
  attachToProcessEnv: true,
});
```

AWS Auth (when running on AWS with an IAM role):

```typescript
await client.auth().awsIamAuth.login({
  identityId: "<machine-identity-id>",
});
```

Access token already obtained elsewhere:

```typescript
client.auth().accessToken("<access-token>");
```

The SDK does not renew tokens automatically. Renew before TTL expiry (`universalAuth.renew()` / `awsIamAuth.renew()`), or log in again after max TTL.

Docs: https://infisical.com/docs/sdks/languages/node

## Guidance

- Never hard-code client secrets or access tokens; use environment variables or a secret store.
- Scope the machine identity with least privilege (project, environment, path).
- For long-running processes, plan token renewal against Access Token TTL / Max TTL.
- Other languages follow the same model: create client → authenticate → `list`/`get` secrets. Use the language page under https://infisical.com/docs/sdks/overview for exact APIs.
