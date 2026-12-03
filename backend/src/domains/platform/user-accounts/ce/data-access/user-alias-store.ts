import { TableName } from "@app/db/schemas";
import { TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseError } from "@app/lib/errors";

import { TUserAliasStore } from "../services/dependencies";

// `user_aliases`: the user's identity provider addresses. Only the delete an email change needs lives here so far.
export class UserAliasStore implements TUserAliasStore {
  constructor(private readonly connection: TStoreConnection) {}

  async deleteByUserId(userId: string): Promise<void> {
    try {
      await this.connection.writer()(TableName.UserAliases).where({ userId }).delete();
    } catch (error) {
      throw new DatabaseError({ error, name: "Delete user aliases by user" });
    }
  }
}
