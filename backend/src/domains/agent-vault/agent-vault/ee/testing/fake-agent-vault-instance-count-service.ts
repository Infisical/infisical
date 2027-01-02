import type { TReadOptions } from "@app/domains/lib/data-access";

import { TAgentVaultInstanceCounts, TAgentVaultInstanceCountService } from "../services/instance-count/service";

export class FakeAgentVaultInstanceCountService implements TAgentVaultInstanceCountService {
  counts: TAgentVaultInstanceCounts = {
    agentVaultProxies: 0,
    activeAgentVaultProxies: 0,
    agentVaultMcpGateways: 0,
    activeAgentVaultMcpGateways: 0,
    enabledManagedAgentVaultMcpGateways: 0,
    agentVaultAccessBundles: 0,
    agentVaultServices: 0
  };

  lastOptions?: TReadOptions;

  async getInstanceCounts(options?: TReadOptions): Promise<TAgentVaultInstanceCounts> {
    this.lastOptions = options;
    return this.counts;
  }
}
