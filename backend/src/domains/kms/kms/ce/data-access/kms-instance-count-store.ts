import { TableName } from "@app/db/schemas";
import { toCount, TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseError } from "@app/lib/errors";

import { TKmsInstanceCounts, TKmsInstanceCountStore } from "../services/dependencies";

export class KmsInstanceCountStore implements TKmsInstanceCountStore {
  constructor(private readonly connection: TStoreConnection) {}

  async getInstanceCounts(options?: TReadOptions): Promise<TKmsInstanceCounts> {
    try {
      const knex = this.connection.reader(options);
      const kmipClients = await knex(TableName.KmipClient).count().first();

      return { kmipClients: toCount(kmipClients?.count) };
    } catch (error) {
      throw new DatabaseError({ error, name: "GetKmsInstanceCounts" });
    }
  }
}
