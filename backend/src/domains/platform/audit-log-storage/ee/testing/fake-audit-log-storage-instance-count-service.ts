import { TReadOptions } from "@app/domains/lib/data-access";

import {
  TAuditLogStorageInstanceCounts,
  TAuditLogStorageInstanceCountService
} from "../services/instance-count/service";

export class FakeAuditLogStorageInstanceCountService implements TAuditLogStorageInstanceCountService {
  counts: TAuditLogStorageInstanceCounts = { auditLogStreams: 0 };

  lastOptions?: TReadOptions;

  async getInstanceCounts(options?: TReadOptions): Promise<TAuditLogStorageInstanceCounts> {
    this.lastOptions = options;
    return this.counts;
  }
}
