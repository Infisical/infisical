import { TKeyStoreFactory } from "@app/keystore/keystore";
import { logger } from "@app/lib/logger";

import { MCP_LIMITS } from "./protection";

type TMemoKeyStore = Pick<TKeyStoreFactory, "getItem" | "setItemWithExpiry">;

export const mcpRejectedRefreshKey = (serviceId: string, tokenHash: string) =>
  `agent-vault-mcp-rejected-refresh:${serviceId}:${tokenHash}`;

// An OAuth token the MCP server rejected straight after Infisical refreshed it, remembered for a few seconds on every
// pod. Refreshing again would get the same answer, and a server that rejects every token would otherwise cost the
// OAuth provider a token request, and the service a rotated refresh token, on each call. A Redis failure is a miss, so
// the token is refreshed as before.
export const mcpRejectedRefreshMemoFactory = (keyStore: TMemoKeyStore) => {
  const has = async (serviceId: string, tokenHash: string) => {
    try {
      return (await keyStore.getItem(mcpRejectedRefreshKey(serviceId, tokenHash))) !== null;
    } catch (error) {
      logger.warn(error, `agentVaultManagedMcp: rejected refresh memo read failed [serviceId=${serviceId}]`);
      return false;
    }
  };

  const remember = async (serviceId: string, tokenHash: string) => {
    try {
      await keyStore.setItemWithExpiry(
        mcpRejectedRefreshKey(serviceId, tokenHash),
        MCP_LIMITS.rejectedRefreshMemoSeconds,
        "1"
      );
    } catch (error) {
      logger.warn(error, `agentVaultManagedMcp: rejected refresh memo write failed [serviceId=${serviceId}]`);
    }
  };

  return { has, remember };
};

export type TMcpRejectedRefreshMemo = ReturnType<typeof mcpRejectedRefreshMemoFactory>;
