import { TReadOptions } from "@app/domains/lib/data-access";

import { TApprovalsInstanceCounts, TApprovalsInstanceCountService } from "../services/instance-count/service";

export class FakeApprovalsInstanceCountService implements TApprovalsInstanceCountService {
  counts: TApprovalsInstanceCounts = { secretApprovalPolicies: 0, accessApprovalPolicies: 0 };

  lastOptions?: TReadOptions;

  async getInstanceCounts(options?: TReadOptions): Promise<TApprovalsInstanceCounts> {
    this.lastOptions = options;
    return this.counts;
  }
}
