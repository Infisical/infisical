import { TReadOptions } from "@app/domains/lib/data-access";

import { TKmsInstanceCounts, TKmsInstanceCountService } from "../services/instance-count/service";

export class FakeKmsInstanceCountService implements TKmsInstanceCountService {
  counts: TKmsInstanceCounts = {
    kmipClients: 0
  };

  lastOptions?: TReadOptions;

  async getInstanceCounts(options?: TReadOptions) {
    this.lastOptions = options;
    return this.counts;
  }
}
