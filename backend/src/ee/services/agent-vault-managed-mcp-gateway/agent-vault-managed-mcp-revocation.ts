import { TKeyStoreFactory } from "@app/keystore/keystore";
import { logger } from "@app/lib/logger";

// Longer than the auth cache's 60 seconds and any replica lag, so a session Agent Vault revoked is refused on its next
// call to the managed MCP gateway, on any pod, even while a cached entry or a lagging replica still shows it live.
export const MANAGED_MCP_REVOKED_MARKER_TTL_SECONDS = 5 * 60;

export const managedMcpRevokedMarkerKey = (sessionId: string) => `agent-vault-mcp-revoked:${sessionId}`;

// Written after the revoke commits. A failed write is only logged: the revoke stands, and the managed MCP gateway
// refuses the session once its cached entry expires, as the CLI does at its next poll.
export const markManagedMcpSessionsRevoked = async (
  keyStore: Pick<TKeyStoreFactory, "setItemWithExpiry">,
  sessionIds: string[]
) => {
  await Promise.all(
    sessionIds.map(async (sessionId) => {
      try {
        await keyStore.setItemWithExpiry(
          managedMcpRevokedMarkerKey(sessionId),
          MANAGED_MCP_REVOKED_MARKER_TTL_SECONDS,
          "1"
        );
      } catch (error) {
        logger.warn(
          error,
          `Failed to mark a revoked Agent Vault app session for the MCP gateway [sessionId=${sessionId}]`
        );
      }
    })
  );
};
