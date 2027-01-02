import { TableName } from "@app/db/schemas";
import { toCount, TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseError } from "@app/lib/errors";

import { TAuditLogStorageInstanceCounts, TAuditLogStorageInstanceCountStore } from "../services/dependencies";

export class AuditLogStorageInstanceCountStore implements TAuditLogStorageInstanceCountStore {
  constructor(private readonly connection: TStoreConnection) {}

  async getInstanceCounts(options?: TReadOptions): Promise<TAuditLogStorageInstanceCounts> {
    try {
      const row = await this.connection.reader(options)(TableName.AuditLogStream).count().first();
      return { auditLogStreams: toCount(row?.count) };
    } catch (error) {
      throw new DatabaseError({ error, name: "GetAuditLogStorageInstanceCounts" });
    }
  }
}
