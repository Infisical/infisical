import { TableName } from "@app/db/schemas";
import { toCount, TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseError } from "@app/lib/errors";

import { TUserAccountsInstanceCounts, TUserAccountsInstanceCountStore } from "../services/dependencies";

export class UserAccountsInstanceCountStore implements TUserAccountsInstanceCountStore {
  constructor(private readonly connection: TStoreConnection) {}

  async getInstanceCounts(options?: TReadOptions): Promise<TUserAccountsInstanceCounts> {
    try {
      const row = await this.connection.reader(options)(TableName.Users).where({ isGhost: false }).count().first();
      return { users: toCount(row?.count) };
    } catch (error) {
      throw new DatabaseError({ error, name: "Count UserAccounts instance totals" });
    }
  }
}
