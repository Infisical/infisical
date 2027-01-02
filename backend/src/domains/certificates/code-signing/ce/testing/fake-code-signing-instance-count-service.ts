import { TReadOptions } from "@app/domains/lib/data-access";

import { TCodeSigningInstanceCounts, TCodeSigningInstanceCountService } from "../services/instance-count/service";

export class FakeCodeSigningInstanceCountService implements TCodeSigningInstanceCountService {
  counts: TCodeSigningInstanceCounts = {
    pkiSigners: 0
  };

  lastOptions?: TReadOptions;

  async getInstanceCounts(options?: TReadOptions) {
    this.lastOptions = options;
    return this.counts;
  }
}
