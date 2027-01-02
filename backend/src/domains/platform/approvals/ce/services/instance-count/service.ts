import { TReadOptions } from "@app/domains/lib/data-access";

import { TApprovalsInstanceCounts, TApprovalsInstanceCountStore } from "../dependencies";

export type { TApprovalsInstanceCounts } from "../dependencies";

export type TApprovalsInstanceCountService = {
  getInstanceCounts(options?: TReadOptions): Promise<TApprovalsInstanceCounts>;
};

export class ApprovalsInstanceCountService implements TApprovalsInstanceCountService {
  constructor(private readonly instanceCountStore: TApprovalsInstanceCountStore) {}

  getInstanceCounts(options?: TReadOptions): Promise<TApprovalsInstanceCounts> {
    return this.instanceCountStore.getInstanceCounts(options);
  }
}
