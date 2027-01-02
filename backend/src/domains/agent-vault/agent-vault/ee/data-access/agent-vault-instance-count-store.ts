import { TableName } from "@app/db/schemas";
import { toCount, TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { AgentVaultProxyHosting, AgentVaultProxyType } from "@app/ee/services/agent-vault/agent-vault-enums";
import { DatabaseError } from "@app/lib/errors";

import { TAgentVaultInstanceCounts, TAgentVaultInstanceCountStore } from "../services/dependencies";

export class AgentVaultInstanceCountStore implements TAgentVaultInstanceCountStore {
  constructor(private readonly connection: TStoreConnection) {}

  async getInstanceCounts(options?: TReadOptions): Promise<TAgentVaultInstanceCounts> {
    try {
      const knex = this.connection.reader(options);

      // Self-hosted only, so the counts mean what they did before every project got a managed MCP gateway.
      const countProxiesOfType = async (type: AgentVaultProxyType, { isActive = false } = {}) => {
        const query = knex(TableName.AgentVaultProxy).where({ type, hosting: AgentVaultProxyHosting.SelfHosted });
        if (isActive) {
          void query
            .whereNotNull("heartbeat")
            .whereRaw(`"heartbeat" > NOW() - make_interval(secs => "pollInterval" * 3)`);
        }
        const row = await query.count().first();
        return toCount(row?.count);
      };

      const countEnabledManagedMcpGateways = async () => {
        const row = await knex(TableName.AgentVaultProxy)
          .where({ hosting: AgentVaultProxyHosting.Managed, enabled: true })
          .count()
          .first();
        return toCount(row?.count);
      };

      const countAccessBundles = async () => {
        const row = await knex(TableName.AgentVaultAccessBundle).count().first();
        return toCount(row?.count);
      };

      // A project's own services, not the ones sent with a session, so the count means what it did before they shared
      // a table.
      const countProjectServices = async () => {
        const row = await knex(TableName.AgentVaultService).whereNull("sessionId").count().first();
        return toCount(row?.count);
      };

      const [
        agentVaultProxies,
        activeAgentVaultProxies,
        agentVaultMcpGateways,
        activeAgentVaultMcpGateways,
        enabledManagedAgentVaultMcpGateways,
        agentVaultAccessBundles,
        agentVaultServices
      ] = await Promise.all([
        countProxiesOfType(AgentVaultProxyType.Proxy),
        countProxiesOfType(AgentVaultProxyType.Proxy, { isActive: true }),
        countProxiesOfType(AgentVaultProxyType.McpGateway),
        countProxiesOfType(AgentVaultProxyType.McpGateway, { isActive: true }),
        countEnabledManagedMcpGateways(),
        countAccessBundles(),
        countProjectServices()
      ]);

      return {
        agentVaultProxies,
        activeAgentVaultProxies,
        agentVaultMcpGateways,
        activeAgentVaultMcpGateways,
        enabledManagedAgentVaultMcpGateways,
        agentVaultAccessBundles,
        agentVaultServices
      };
    } catch (error) {
      throw new DatabaseError({ error, name: "Count Agent Vault instance resources" });
    }
  }
}
