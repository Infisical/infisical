import { beforeAll, describe, expect, test, vi } from "vitest";

import { crypto } from "@app/lib/crypto/cryptography";
import { initLogger } from "@app/lib/logger";

import { TResolvedService, TResolvedServiceHook } from "../agent-vault-proxy/agent-vault-proxy-types";
import {
  AgentVaultCredentialType,
  AgentVaultMcpTransport,
  AgentVaultMemberType,
  AgentVaultServiceType,
  AgentVaultSessionSource
} from "../agent-vault/agent-vault-enums";
import {
  hashManagedMcpToken,
  MANAGED_MCP_AUTH_CACHE_VERSION,
  managedMcpAuthCacheFactory,
  managedMcpAuthCacheKey,
  TManagedMcpAuth,
  TManagedMcpResolved
} from "./auth-cache";

const TOKEN = "header.payload.signature";
const ORG_ID = "org-1";

const createKeyStore = () => {
  const items = new Map<string, string>();
  const ttls = new Map<string, number>();
  return {
    items,
    ttls,
    getItem: vi.fn(async (key: string) => items.get(key) ?? null),
    getItemPrimary: vi.fn(async (key: string) => items.get(key) ?? null),
    setItemWithExpiry: vi.fn(async (key: string, ttl: number | string, value: string | number | Buffer) => {
      items.set(key, String(value));
      ttls.set(key, Number(ttl));
      return "OK" as const;
    }),
    incrementByIfUnderLimitWithFixedExpiry: vi.fn(async (key: string, value: number, limit: number) => {
      const current = Number(items.get(key) ?? 0);
      if (current + value > limit) return -1;
      items.set(key, String(current + value));
      return current + value;
    })
  };
};

const authFor = (overrides: Partial<TManagedMcpAuth> = {}, credential = "lin_secret"): TManagedMcpAuth =>
  ({
    mcpGatewayId: "gateway-1",
    resolved: {
      sessionId: "session-1",
      services: [{ id: "service-1", credential: { type: "bearer", value: credential } }],
      sessionLogs: { enabled: false, sessionKey: null },
      session: {}
    },
    signIn: { userId: "user-1", userEmail: null, orgId: ORG_ID, rootOrgId: ORG_ID },
    expiresAtMs: Date.now() + 3600_000,
    validUntilMs: Date.now() + 60_500,
    ...overrides
  }) as unknown as TManagedMcpAuth;

beforeAll(async () => {
  initLogger();
  await crypto.initialize(async () => null);
});

describe("managed MCP auth cache", () => {
  test("a stored entry is found again by the same token, and only for the same MCP gateway", async () => {
    const keyStore = createKeyStore();
    const cache = managedMcpAuthCacheFactory(keyStore);
    expect(await cache.put(TOKEN, authFor())).toBe(true);

    expect((await cache.get(TOKEN, "gateway-1"))?.resolved.sessionId).toBe("session-1");
    expect(await cache.get(TOKEN, "gateway-2")).toBeNull();
    expect(await cache.get("another.token.here", "gateway-1")).toBeNull();
  });

  test("Redis holds neither the token nor the credentials, only a sealed entry under the token's hash", async () => {
    const keyStore = createKeyStore();
    const cache = managedMcpAuthCacheFactory(keyStore);
    await cache.put(TOKEN, authFor());
    const [key, stored] = [...keyStore.items].find(([k]) => k.startsWith("agent-vault-mcp-auth:"))!;
    expect(key).toBe(managedMcpAuthCacheKey(TOKEN));
    expect(key).not.toContain(TOKEN);
    expect(stored).not.toContain("lin_secret");
  });

  test("the key carries the cache's version, so pods of two releases never read each other's entries", () => {
    expect(MANAGED_MCP_AUTH_CACHE_VERSION).toBe("v1");
    expect(managedMcpAuthCacheKey(TOKEN)).toBe(`agent-vault-mcp-auth:v1:${hashManagedMcpToken(TOKEN)}`);
  });

  test("a miss is null, and so is an entry that won't open", async () => {
    const keyStore = createKeyStore();
    const cache = managedMcpAuthCacheFactory(keyStore);
    expect(await cache.get(TOKEN, "gateway-1")).toBeNull();
    keyStore.items.set(managedMcpAuthCacheKey(TOKEN), "not sealed");
    expect(await cache.get(TOKEN, "gateway-1")).toBeNull();
  });

  test("lives 60 seconds at most, and never past the token's expiry", async () => {
    const keyStore = createKeyStore();
    const cache = managedMcpAuthCacheFactory(keyStore);
    await cache.put(TOKEN, authFor());
    expect(keyStore.ttls.get(managedMcpAuthCacheKey(TOKEN))).toBe(60);

    await cache.put("short.lived.token", authFor({ expiresAtMs: Date.now() + 20_500 }));
    expect(keyStore.ttls.get(managedMcpAuthCacheKey("short.lived.token"))).toBe(20);

    expect(await cache.put("expired.token.x", authFor({ expiresAtMs: Date.now() - 1 }))).toBe(false);
  });

  test("saving an entry again, as a service token refresh does, keeps the minute it started with", async () => {
    const keyStore = createKeyStore();
    const cache = managedMcpAuthCacheFactory(keyStore);
    await cache.put(TOKEN, authFor({ validUntilMs: Date.now() + 10_500 }));
    expect(keyStore.ttls.get(managedMcpAuthCacheKey(TOKEN))).toBe(10);

    expect(await cache.put("stale.token.x", authFor({ validUntilMs: Date.now() - 1 }))).toBe(false);
    expect(keyStore.items.has(managedMcpAuthCacheKey("stale.token.x"))).toBe(false);
  });

  test("an entry over 64 KiB isn't cached", async () => {
    const keyStore = createKeyStore();
    const cache = managedMcpAuthCacheFactory(keyStore);
    expect(await cache.put(TOKEN, authFor({}, "x".repeat(70 * 1024)))).toBe(false);
    expect(keyStore.items.has(managedMcpAuthCacheKey(TOKEN))).toBe(false);
  });

  test("past the org's cache bytes for the minute the entry isn't cached, and the call still works", async () => {
    const keyStore = createKeyStore();
    keyStore.items.set(`agent-vault-mcp-auth-bytes:org:${ORG_ID}`, String(16 * 1024 * 1024));
    const cache = managedMcpAuthCacheFactory(keyStore);
    expect(await cache.put(TOKEN, authFor())).toBe(false);
  });

  test("the revoked marker is read from the primary, and a failed read can't vouch for the session", async () => {
    const keyStore = createKeyStore();
    const cache = managedMcpAuthCacheFactory(keyStore);
    expect(await cache.isRevoked("session-1")).toBe(false);
    keyStore.items.set("agent-vault-mcp-revoked:session-1", "1");
    expect(await cache.isRevoked("session-1")).toBe(true);
    expect(keyStore.getItemPrimary).toHaveBeenCalledWith("agent-vault-mcp-revoked:session-1");

    keyStore.getItemPrimary.mockRejectedValueOnce(new Error("OOM"));
    expect(await cache.isRevoked("session-1")).toBeNull();
  });
});

// Every field of a cached sign-in, optional ones included. Each piece is typed Required<>, so type-checking fails when a
// field is added to TManagedMcpAuth or to the resolve output and not here; adding it here then fails the test below.
type TCredential = TResolvedService["credential"];
const everyCredential: { [K in TCredential["type"]]: Required<Extract<TCredential, { type: K }>> } = {
  [AgentVaultCredentialType.Bearer]: {
    type: AgentVaultCredentialType.Bearer,
    headerName: "Authorization",
    headerPrefix: "Bearer",
    value: "token",
    source: AgentVaultCredentialType.OAuth,
    expiresAt: null
  },
  [AgentVaultCredentialType.Basic]: { type: AgentVaultCredentialType.Basic, username: "u", password: "p" },
  [AgentVaultCredentialType.SshKey]: {
    type: AgentVaultCredentialType.SshKey,
    username: "u",
    privateKey: "k",
    certificate: "c"
  },
  [AgentVaultCredentialType.Passthrough]: { type: AgentVaultCredentialType.Passthrough }
};
const everyHookField: Required<TResolvedServiceHook> = {
  id: "hook-1",
  name: "hook",
  url: "https://hooks.example.com",
  secret: "s",
  methods: ["POST"],
  paths: ["/"],
  tools: ["search"]
};
const everyServiceField: Required<TManagedMcpResolved["services"][number]> = {
  id: "service-1",
  name: "linear",
  accessBundleName: "Engineering",
  type: AgentVaultServiceType.Mcp,
  hostPattern: "mcp.linear.app",
  native: { host: "db", port: 5432, nativePort: null, database: "app", tls: { enabled: true, verify: true, ca: null } },
  allowedMethods: ["POST"],
  allowedPathPrefixes: ["/"],
  allowedTools: ["search"],
  mcp: { serverUrl: "https://mcp.linear.app/mcp", transport: AgentVaultMcpTransport.StreamableHttp },
  description: "Orders",
  credential: everyCredential[AgentVaultCredentialType.Bearer],
  customHeaders: [{ name: "X-Team", prefix: "", value: "eng" }],
  substitutions: [{ placeholder: "{{team}}", surfaces: ["path"], value: "eng" }],
  personalValuesMissing: false,
  credentialRemoved: false,
  credentialNotConnected: false,
  responseMasking: { patterns: ["a"], jsonKeys: ["k"], cardNumbers: true },
  responseMaskingUnavailable: true,
  memberProvided: false,
  accessBundleId: "bundle-1",
  hook: everyHookField
};
const everyResolvedField: Required<TManagedMcpResolved> = {
  sessionId: "session-1",
  expiresAt: new Date(0),
  services: [everyServiceField],
  sessionLogs: { enabled: true, sessionKey: null },
  session: {
    source: AgentVaultSessionSource.App,
    client: { id: "https://claude.ai/client", name: "Claude", host: "claude.ai", key: "claude" },
    label: null,
    metadata: {},
    actor: { type: AgentVaultMemberType.User, id: "user-1", name: "Ana", email: null },
    onBehalfOf: { id: "user-2", name: "Ben", email: null }
  }
};
const everyAuthField: Required<TManagedMcpAuth> = {
  mcpGatewayId: "gateway-1",
  resolved: everyResolvedField,
  signIn: { userId: "user-1", userEmail: null, orgId: ORG_ID, rootOrgId: ORG_ID },
  expiresAtMs: 0,
  validUntilMs: 0
};

const fieldPaths = (value: unknown, path: string): string[] => {
  if (Array.isArray(value)) {
    const inner = value.flatMap((item) => fieldPaths(item, `${path}[]`));
    return inner.length ? [...new Set(inner)] : [path];
  }
  if (value && typeof value === "object" && !(value instanceof Date) && Object.keys(value).length) {
    return Object.entries(value).flatMap(([key, child]) => fieldPaths(child, path ? `${path}.${key}` : key));
  }
  return [path];
};

describe("the shape of a cached sign-in", () => {
  const BUMP =
    "The fields of a cached managed MCP sign-in changed (TManagedMcpAuth, or the resolve output it holds). Pods of the " +
    "previous release read these entries from Redis during a rolling deploy, so bump MANAGED_MCP_AUTH_CACHE_VERSION in " +
    "auth-cache.ts (it versions the Redis key and the sealing key), then update this list.";

  test("is the one this cache version was released with", () => {
    expect(fieldPaths(everyAuthField, "").sort(), BUMP).toEqual(
      [
        "expiresAtMs",
        "mcpGatewayId",
        "resolved.expiresAt",
        "resolved.services[].accessBundleId",
        "resolved.services[].accessBundleName",
        "resolved.services[].allowedMethods[]",
        "resolved.services[].allowedPathPrefixes[]",
        "resolved.services[].allowedTools[]",
        "resolved.services[].credential.expiresAt",
        "resolved.services[].credential.headerName",
        "resolved.services[].credential.headerPrefix",
        "resolved.services[].credential.source",
        "resolved.services[].credential.type",
        "resolved.services[].credential.value",
        "resolved.services[].credentialNotConnected",
        "resolved.services[].credentialRemoved",
        "resolved.services[].customHeaders[].name",
        "resolved.services[].customHeaders[].prefix",
        "resolved.services[].customHeaders[].value",
        "resolved.services[].description",
        "resolved.services[].hook.id",
        "resolved.services[].hook.methods[]",
        "resolved.services[].hook.name",
        "resolved.services[].hook.paths[]",
        "resolved.services[].hook.secret",
        "resolved.services[].hook.tools[]",
        "resolved.services[].hook.url",
        "resolved.services[].hostPattern",
        "resolved.services[].id",
        "resolved.services[].mcp.serverUrl",
        "resolved.services[].mcp.transport",
        "resolved.services[].memberProvided",
        "resolved.services[].name",
        "resolved.services[].native.database",
        "resolved.services[].native.host",
        "resolved.services[].native.nativePort",
        "resolved.services[].native.port",
        "resolved.services[].native.tls.ca",
        "resolved.services[].native.tls.enabled",
        "resolved.services[].native.tls.verify",
        "resolved.services[].personalValuesMissing",
        "resolved.services[].responseMasking.cardNumbers",
        "resolved.services[].responseMasking.jsonKeys[]",
        "resolved.services[].responseMasking.patterns[]",
        "resolved.services[].responseMaskingUnavailable",
        "resolved.services[].substitutions[].placeholder",
        "resolved.services[].substitutions[].surfaces[]",
        "resolved.services[].substitutions[].value",
        "resolved.services[].type",
        "resolved.session.actor.email",
        "resolved.session.actor.id",
        "resolved.session.actor.name",
        "resolved.session.actor.type",
        "resolved.session.client.host",
        "resolved.session.client.id",
        "resolved.session.client.key",
        "resolved.session.client.name",
        "resolved.session.label",
        "resolved.session.metadata",
        "resolved.session.onBehalfOf.email",
        "resolved.session.onBehalfOf.id",
        "resolved.session.onBehalfOf.name",
        "resolved.session.source",
        "resolved.sessionId",
        "resolved.sessionLogs.enabled",
        "resolved.sessionLogs.sessionKey",
        "signIn.orgId",
        "signIn.rootOrgId",
        "signIn.userEmail",
        "signIn.userId",
        "validUntilMs"
      ].sort()
    );
    expect(
      Object.fromEntries(Object.entries(everyCredential).map(([type, credential]) => [type, Object.keys(credential)])),
      BUMP
    ).toEqual({
      [AgentVaultCredentialType.Bearer]: ["type", "headerName", "headerPrefix", "value", "source", "expiresAt"],
      [AgentVaultCredentialType.Basic]: ["type", "username", "password"],
      [AgentVaultCredentialType.SshKey]: ["type", "username", "privateKey", "certificate"],
      [AgentVaultCredentialType.Passthrough]: ["type"]
    });
  });
});
