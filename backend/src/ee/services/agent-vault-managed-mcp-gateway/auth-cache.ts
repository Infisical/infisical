import { createHash, hkdfSync } from "node:crypto";

import { TKeyStoreFactory } from "@app/keystore/keystore";
import { createThrottledRedisErrorLogger } from "@app/lib/config/redis";
import { crypto, SymmetricKeySize } from "@app/lib/crypto/cryptography";

import { TAgentVaultProxyServiceFactory } from "../agent-vault-proxy/agent-vault-proxy-service";
import { managedMcpRevokedMarkerKey } from "./agent-vault-managed-mcp-revocation";
import { MCP_LIMITS } from "./protection";

type TAuthCacheKeyStore = Pick<
  TKeyStoreFactory,
  "getItem" | "getItemPrimary" | "setItemWithExpiry" | "incrementByIfUnderLimitWithFixedExpiry"
>;

export type TManagedMcpResolved = Awaited<
  ReturnType<TAgentVaultProxyServiceFactory["resolveManagedMcpSession"]>
>["resolved"];

// What one access token resolved to, as every pod reads it from Redis for up to a minute.
export type TManagedMcpAuth = {
  mcpGatewayId: string;
  resolved: TManagedMcpResolved;
  // Kept to match the in-memory blocklist again on every call answered from the cache.
  signIn: { userId: string; userEmail: string | null; orgId: string; rootOrgId: string };
  expiresAtMs: number | null;
  // A minute after the rules were read. A service token refresh saves the entry again but never moves this, so an
  // admin's change still reaches every call within the minute.
  validUntilMs: number;
};

// Pods of two releases share Redis during a rolling deploy, and an entry is read as TManagedMcpAuth with no check of
// its fields. Bump this when a field of TManagedMcpAuth, or of the resolve output it holds, is added, removed or
// changes meaning: the key and the sealing key both carry it, so each release reads only what it wrote.
export const MANAGED_MCP_AUTH_CACHE_VERSION = "v1";

const HKDF_INFO = `infisical-agent-vault-managed-mcp-auth-cache-${MANAGED_MCP_AUTH_CACHE_VERSION}`;

export const hashManagedMcpToken = (token: string) => createHash("sha256").update(token).digest("hex");

export const managedMcpAuthCacheKey = (token: string) =>
  `agent-vault-mcp-auth:${MANAGED_MCP_AUTH_CACHE_VERSION}:${hashManagedMcpToken(token)}`;
export const managedMcpAuthCacheBytesKeys = {
  org: (rootOrgId: string) => `agent-vault-mcp-auth-bytes:org:${rootOrgId}`,
  global: () => "agent-vault-mcp-auth-bytes:global"
};

// The entry holds decrypted credentials, so it is sealed under a key only the token itself yields: Redis alone, or a
// dump of it, reveals nothing, and the key named by the token's hash can't be opened without the token.
const entryKeyFor = (token: string) =>
  Buffer.from(hkdfSync("sha256", Buffer.from(token, "utf8"), Buffer.alloc(0), Buffer.from(HKDF_INFO), 32)).toString(
    "base64"
  );

const seal = (token: string, auth: TManagedMcpAuth) => {
  const { ciphertext, iv, tag } = crypto
    .encryption()
    .symmetric()
    .encrypt({ plaintext: JSON.stringify(auth), key: entryKeyFor(token), keySize: SymmetricKeySize.Bits256 });
  return JSON.stringify({ c: ciphertext, i: iv, t: tag });
};

const open = (token: string, stored: string): TManagedMcpAuth => {
  const { c, i, t } = JSON.parse(stored) as { c: string; i: string; t: string };
  const plaintext = crypto
    .encryption()
    .symmetric()
    .decrypt({ ciphertext: c, iv: i, tag: t, key: entryKeyFor(token), keySize: SymmetricKeySize.Bits256 });
  return JSON.parse(plaintext) as TManagedMcpAuth;
};

export const managedMcpAuthCacheFactory = (keyStore: TAuthCacheKeyStore) => {
  const redisErrorLogger = createThrottledRedisErrorLogger(
    "agent-vault-mcp-auth-cache",
    "Managed MCP gateway auth cache error"
  );
  const logRedisError = (error: unknown, operation: string) =>
    redisErrorLogger.log(error instanceof Error ? error : new Error(String(error)), undefined, { operation });

  // A miss on anything odd: an entry that won't open, belongs to another MCP gateway, or outlived its token.
  const get = async (token: string, mcpGatewayId: string): Promise<TManagedMcpAuth | null> => {
    let stored: string | null;
    try {
      stored = await keyStore.getItem(managedMcpAuthCacheKey(token));
    } catch (error) {
      logRedisError(error, "read");
      return null;
    }
    if (!stored) return null;
    try {
      const auth = open(token, stored);
      if (auth.mcpGatewayId !== mcpGatewayId) return null;
      if (auth.expiresAtMs !== null && auth.expiresAtMs <= Date.now()) return null;
      return auth;
    } catch {
      return null;
    }
  };

  // Never awaited by a caller that could fail on it: a failed or skipped write only means the next call resolves again.
  const put = async (token: string, auth: TManagedMcpAuth) => {
    try {
      const deadlineMs = auth.expiresAtMs === null ? auth.validUntilMs : Math.min(auth.validUntilMs, auth.expiresAtMs);
      const ttl = Math.min(MCP_LIMITS.authCacheTtlSeconds, Math.floor((deadlineMs - Date.now()) / 1000));
      if (ttl <= 0) return false;

      const sealed = seal(token, auth);
      const bytes = Buffer.byteLength(sealed);
      if (bytes > MCP_LIMITS.authCacheMaxEntryBytes) return false;

      const orgTotal = await keyStore.incrementByIfUnderLimitWithFixedExpiry(
        managedMcpAuthCacheBytesKeys.org(auth.signIn.rootOrgId),
        bytes,
        MCP_LIMITS.authCacheOrgBytesPerMinute,
        MCP_LIMITS.rateWindowSeconds
      );
      if (orgTotal < 0) return false;
      const globalTotal = await keyStore.incrementByIfUnderLimitWithFixedExpiry(
        managedMcpAuthCacheBytesKeys.global(),
        bytes,
        MCP_LIMITS.authCacheGlobalBytesPerMinute,
        MCP_LIMITS.rateWindowSeconds
      );
      if (globalTotal < 0) return false;

      await keyStore.setItemWithExpiry(managedMcpAuthCacheKey(token), ttl, sealed);
      return true;
    } catch (error) {
      logRedisError(error, "write");
      return false;
    }
  };

  // Read from the primary on every call, so a session Agent Vault revoked is refused on its next call wherever it lands.
  // A read that fails refuses too: the cache can't vouch for a session it can't check.
  const isRevoked = async (sessionId: string) => {
    try {
      return Boolean(await keyStore.getItemPrimary(managedMcpRevokedMarkerKey(sessionId)));
    } catch (error) {
      logRedisError(error, "revoked-marker-read");
      return null;
    }
  };

  return { get, put, isRevoked };
};

export type TManagedMcpAuthCache = ReturnType<typeof managedMcpAuthCacheFactory>;
