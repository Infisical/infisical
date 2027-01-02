import { TReadOptions } from "@app/domains/lib/data-access";

import { TSecretsInstanceCounts, TSecretsInstanceCountService } from "../services/instance-count/service";

export class FakeSecretsInstanceCountService implements TSecretsInstanceCountService {
  counts: TSecretsInstanceCounts = {
    secrets: 0,
    environments: 0,
    secretSyncs: 0,
    secretSyncBreakdown: {},
    integrations: 0,
    integrationBreakdown: {},
    dynamicSecrets: 0,
    secretRotations: 0,
    webhooks: 0,
    honeyTokens: 0,
    proxiedServices: 0,
    proxiedServicesUsedLast7Days: 0
  };

  lastOptions?: TReadOptions;

  async getInstanceCounts(options?: TReadOptions) {
    this.lastOptions = options;
    return this.counts;
  }
}
