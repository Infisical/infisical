import { TAgentVaultProxies } from "@app/db/schemas";

import { AgentVaultProxyType } from "../agent-vault/agent-vault-enums";

// Per type: a project holds up to this many proxies and, separately, this many MCP gateways.
export const AGENT_VAULT_MAX_PROXIES_PER_PROJECT = 10;

const HEARTBEAT_MISSES_BEFORE_UNHEALTHY = 3;

// Health is derived from the last heartbeat and the poll interval, never stored. Judged against the interval the
// process is running, not the one an admin may have just saved: it only learns a new interval on its next poll, which
// is still scheduled at the old one. Lowering the interval would otherwise report a live one as unreachable until that
// poll landed.
export const isProxyHealthy = (proxy: Pick<TAgentVaultProxies, "heartbeat" | "pollInterval" | "heartbeatTTL">) => {
  if (!proxy.heartbeat) return false;
  const interval = proxy.heartbeatTTL ?? proxy.pollInterval;
  return proxy.heartbeat.getTime() > Date.now() - interval * HEARTBEAT_MISSES_BEFORE_UNHEALTHY * 1000;
};

// Proxies and MCP gateways share one name space per project (one table, one unique name per project).
export const proxyNameTakenMessage = (existing: Pick<TAgentVaultProxies, "type">, name: string) =>
  existing.type === AgentVaultProxyType.McpGateway
    ? `An MCP gateway named '${name}' already exists in this project. Proxies and MCP gateways need different names.`
    : `A proxy named '${name}' already exists`;
