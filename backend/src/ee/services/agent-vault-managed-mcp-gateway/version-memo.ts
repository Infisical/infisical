import { TKeyStoreFactory } from "@app/keystore/keystore";
import { logger } from "@app/lib/logger";

import { isLegacyMcpVersion, MCP_MODERN_VERSION } from "./jsonrpc";
import { MCP_LIMITS } from "./protection";

type TMemoKeyStore = Pick<TKeyStoreFactory, "getItem" | "setItemWithExpiry" | "deleteItem">;

// One key per service, never per URL alone, so one tenant's failures can't change what another's calls do. A service
// id already belongs to one project and org, and the version doesn't depend on whose credential is sent.
export const mcpVersionMemoKey = (serviceId: string) => `agent-vault-mcp-protocol:v1:${serviceId}`;

// Which protocol version a service's server answered last, so a 2025-only server isn't sent a failing 2026 attempt
// first on every call (which would ask the service's hook twice and log an extra row). The version itself is stored,
// so a later protocol version changes nothing here. Written only when a version is learned and never refreshed, so a
// remembered 2025 is tried against 2026 again once a day. A Redis failure, or a value this release can't read, is a
// miss.
export const mcpVersionMemoFactory = (keyStore: TMemoKeyStore) => {
  const get = async (serviceId: string, serverUrl: string): Promise<string | null> => {
    try {
      const raw = await keyStore.getItem(mcpVersionMemoKey(serviceId));
      if (!raw) return null;
      const parsed = JSON.parse(raw) as { version?: unknown; url?: unknown } | null;
      if (!parsed || typeof parsed !== "object" || typeof parsed.version !== "string") return null;
      // Learned from another server: the service now points elsewhere, whose version this one's says nothing about.
      if (parsed.url !== serverUrl) return null;
      return parsed.version === MCP_MODERN_VERSION || isLegacyMcpVersion(parsed.version) ? parsed.version : null;
    } catch (error) {
      logger.warn(error, `agentVaultManagedMcp: protocol version memo read failed [serviceId=${serviceId}]`);
      return null;
    }
  };

  const learn = async (serviceId: string, serverUrl: string, version: string) => {
    try {
      await keyStore.setItemWithExpiry(
        mcpVersionMemoKey(serviceId),
        MCP_LIMITS.versionMemoTtlSeconds,
        JSON.stringify({ version, url: serverUrl })
      );
    } catch (error) {
      logger.warn(error, `agentVaultManagedMcp: protocol version memo write failed [serviceId=${serviceId}]`);
    }
  };

  const forget = async (serviceId: string) => {
    try {
      await keyStore.deleteItem(mcpVersionMemoKey(serviceId));
    } catch (error) {
      logger.warn(error, `agentVaultManagedMcp: protocol version memo delete failed [serviceId=${serviceId}]`);
    }
  };

  return { get, learn, forget };
};

export type TMcpVersionMemo = ReturnType<typeof mcpVersionMemoFactory>;
