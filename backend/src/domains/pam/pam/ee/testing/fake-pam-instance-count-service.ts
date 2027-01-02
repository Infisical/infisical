import type { TReadOptions } from "@app/domains/lib/data-access";

import { TPamInstanceCounts, TPamInstanceCountService } from "../services/instance-count/service";

export class FakePamInstanceCountService implements TPamInstanceCountService {
  counts: TPamInstanceCounts = { pamResources: 0, pamAccounts: 0, pamAccountTypeBreakdown: {} };

  lastOptions?: TReadOptions;

  async getInstanceCounts(options?: TReadOptions): Promise<TPamInstanceCounts> {
    this.lastOptions = options;
    return this.counts;
  }
}
