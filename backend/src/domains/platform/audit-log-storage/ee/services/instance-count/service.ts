import { TReadOptions } from "@app/domains/lib/data-access";

import { TAuditLogStorageInstanceCounts, TAuditLogStorageInstanceCountStore } from "../dependencies";

export type { TAuditLogStorageInstanceCounts } from "../dependencies";

export type TAuditLogStorageInstanceCountService = {
  getInstanceCounts(options?: TReadOptions): Promise<TAuditLogStorageInstanceCounts>;
};

export class AuditLogStorageInstanceCountService implements TAuditLogStorageInstanceCountService {
  constructor(private readonly instanceCountStore: TAuditLogStorageInstanceCountStore) {}

  getInstanceCounts(options?: TReadOptions): Promise<TAuditLogStorageInstanceCounts> {
    return this.instanceCountStore.getInstanceCounts(options);
  }
}
