import { TableName } from "@app/db/schemas";
import { toCount, TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseError } from "@app/lib/errors";

import { TAppConnectionsInstanceCounts, TAppConnectionsInstanceCountStore } from "../services/dependencies";

export class AppConnectionsInstanceCountStore implements TAppConnectionsInstanceCountStore {
  constructor(private readonly connection: TStoreConnection) {}

  async getInstanceCounts(options?: TReadOptions): Promise<TAppConnectionsInstanceCounts> {
    try {
      const row = await this.connection.reader(options)(TableName.AppConnection).count().first();
      return { appConnections: toCount(row?.count) };
    } catch (error) {
      throw new DatabaseError({ error, name: "GetAppConnectionsInstanceCounts" });
    }
  }
}
