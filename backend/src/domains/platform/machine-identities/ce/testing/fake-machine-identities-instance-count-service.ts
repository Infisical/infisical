import { TReadOptions } from "@app/domains/lib/data-access";

import {
  TMachineIdentitiesInstanceCounts,
  TMachineIdentitiesInstanceCountService
} from "../services/instance-count/service";

export class FakeMachineIdentitiesInstanceCountService implements TMachineIdentitiesInstanceCountService {
  counts: TMachineIdentitiesInstanceCounts = {
    identities: 0,
    authMethods: 0,
    authMethodBreakdown: {}
  };

  lastOptions?: TReadOptions;

  async getInstanceCounts(options?: TReadOptions) {
    this.lastOptions = options;
    return this.counts;
  }
}
