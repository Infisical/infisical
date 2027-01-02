import { TReadOptions } from "@app/domains/lib/data-access";

import { TAccessControlInstanceCounts, TAccessControlInstanceCountStore } from "../dependencies";

export type { TAccessControlInstanceCounts };

export type TAccessControlInstanceCountService = {
  getInstanceCounts(options?: TReadOptions): Promise<TAccessControlInstanceCounts>;
};

export class AccessControlInstanceCountService implements TAccessControlInstanceCountService {
  constructor(private readonly accessControlInstanceCountStore: TAccessControlInstanceCountStore) {}

  getInstanceCounts(options?: TReadOptions): Promise<TAccessControlInstanceCounts> {
    return this.accessControlInstanceCountStore.getInstanceCounts(options);
  }
}
