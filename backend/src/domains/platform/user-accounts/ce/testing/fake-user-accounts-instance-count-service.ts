import { TReadOptions } from "@app/domains/lib/data-access";

import { TUserAccountsInstanceCounts, TUserAccountsInstanceCountService } from "../services/instance-count/service";

export class FakeUserAccountsInstanceCountService implements TUserAccountsInstanceCountService {
  counts: TUserAccountsInstanceCounts = {
    users: 0
  };

  lastOptions?: TReadOptions;

  async getInstanceCounts(options?: TReadOptions) {
    this.lastOptions = options;
    return this.counts;
  }
}
