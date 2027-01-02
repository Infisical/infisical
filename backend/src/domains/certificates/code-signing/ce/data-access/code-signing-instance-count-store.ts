import { TableName } from "@app/db/schemas";
import { toCount, TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseError } from "@app/lib/errors";

import { TCodeSigningInstanceCounts, TCodeSigningInstanceCountStore } from "../services/dependencies";

export class CodeSigningInstanceCountStore implements TCodeSigningInstanceCountStore {
  constructor(private readonly connection: TStoreConnection) {}

  async getInstanceCounts(options?: TReadOptions): Promise<TCodeSigningInstanceCounts> {
    try {
      const knex = this.connection.reader(options);
      const pkiSigners = await knex(TableName.PkiSigners).count().first();

      return { pkiSigners: toCount(pkiSigners?.count) };
    } catch (error) {
      throw new DatabaseError({ error, name: "GetCodeSigningInstanceCounts" });
    }
  }
}
