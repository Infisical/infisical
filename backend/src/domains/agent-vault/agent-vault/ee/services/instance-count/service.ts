import type { TReadOptions } from "@app/domains/lib/data-access";

import type { TAgentVaultInstanceCounts, TAgentVaultInstanceCountStore } from "../dependencies";

export type { TAgentVaultInstanceCounts };

export type TAgentVaultInstanceCountService = {
  getInstanceCounts(options?: TReadOptions): Promise<TAgentVaultInstanceCounts>;
};

export class AgentVaultInstanceCountService implements TAgentVaultInstanceCountService {
  constructor(private readonly agentVaultInstanceCountStore: TAgentVaultInstanceCountStore) {}

  getInstanceCounts(options?: TReadOptions): Promise<TAgentVaultInstanceCounts> {
    return this.agentVaultInstanceCountStore.getInstanceCounts(options);
  }
}
