import { TKeyStoreFactory } from "@app/keystore/keystore";
import { createThrottledRedisErrorLogger } from "@app/lib/config/redis";

import { MCP_LIMITS } from "./limits";

type TRateKeyStore = Pick<TKeyStoreFactory, "incrementByIfUnderLimitWithFixedExpiry">;

export const mcpRateKeys = {
  org: (rootOrgId: string) => `agent-vault-mcp-rate:org:${rootOrgId}`,
  orgHost: (rootOrgId: string, host: string) => `agent-vault-mcp-rate:org-host:${rootOrgId}:${host}`,
  host: (host: string) => `agent-vault-mcp-rate:host:${host}`,
  ip: (ip: string) => `agent-vault-mcp-rate:ip:${ip}`,
  toolLists: (sessionId: string) => `agent-vault-mcp-rate:tools-list:${sessionId}`
};

// Fixed 60 second windows, each one counter with a TTL. A Redis error refuses: Redis is required, and an error here
// usually means it is full, when admitting more would only add to the load. The windows keep tenants on shared pods
// from crowding each other, so an instance without the rate limiter (anything but Infisical Cloud) counts nothing.
export const mcpRateWindowsFactory = (keyStore: TRateKeyStore, { enforce }: { enforce: boolean }) => {
  const redisErrorLogger = createThrottledRedisErrorLogger(
    "agent-vault-mcp-rate-windows",
    "Managed MCP gateway rate window check failed, refusing"
  );
  const take = async (key: string, limit: number) => {
    if (!enforce) return true;
    try {
      const total = await keyStore.incrementByIfUnderLimitWithFixedExpiry(key, 1, limit, MCP_LIMITS.rateWindowSeconds);
      return total >= 0;
    } catch (error) {
      redisErrorLogger.log(error instanceof Error ? error : new Error(String(error)));
      return false;
    }
  };

  return {
    org: (rootOrgId: string, isFreeTier: boolean) =>
      take(
        mcpRateKeys.org(rootOrgId),
        isFreeTier ? MCP_LIMITS.freeTierOrgRequestsPerMinute : MCP_LIMITS.orgRequestsPerMinute
      ),
    // Every request that leaves for an outside host: MCP servers and hooks alike.
    destination: async (rootOrgId: string, host: string) => {
      const normalized = host.toLowerCase();
      if (!(await take(mcpRateKeys.orgHost(rootOrgId, normalized), MCP_LIMITS.orgHostRequestsPerMinute))) return false;
      return take(mcpRateKeys.host(normalized), MCP_LIMITS.hostRequestsPerMinute);
    },
    unauthenticated: (ip: string) => take(mcpRateKeys.ip(ip), MCP_LIMITS.unauthenticatedRequestsPerIpPerMinute),
    toolLists: (sessionId: string) => take(mcpRateKeys.toolLists(sessionId), MCP_LIMITS.toolListsPerSignInPerMinute)
  };
};

export type TMcpRateWindows = ReturnType<typeof mcpRateWindowsFactory>;
