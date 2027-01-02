import { TReadOptions } from "@app/domains/lib/data-access";

import { TUserFederationInstanceCounts, TUserFederationInstanceCountService } from "../services/instance-count/service";

export class FakeUserFederationInstanceCountService implements TUserFederationInstanceCountService {
  counts: TUserFederationInstanceCounts = { samlConfigs: 0, oidcConfigs: 0, ldapConfigs: 0, scimTokens: 0 };

  lastOptions?: TReadOptions;

  async getInstanceCounts(options?: TReadOptions): Promise<TUserFederationInstanceCounts> {
    this.lastOptions = options;
    return this.counts;
  }
}
