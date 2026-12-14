import { TableName, TUserActions } from "@app/db/schemas";
import { TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseError } from "@app/lib/errors";

import { UserAction } from "../models/user-action";
import { TUserActionStore } from "../services/dependencies";

export class UserActionStore implements TUserActionStore {
  constructor(private readonly connection: TStoreConnection) {}

  async find(
    { userId, action }: { userId: string; action: string },
    options?: TReadOptions
  ): Promise<UserAction | null> {
    try {
      const row = (await this.connection.reader(options)(TableName.UserAction).where({ userId, action }).first()) as
        | TUserActions
        | undefined;
      return row ? UserAction.restore(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find one user action" });
    }
  }

  async insert(userAction: UserAction): Promise<UserAction> {
    try {
      const [row] = (await this.connection
        .writer()(TableName.UserAction)
        .insert(userAction.toJSON())
        .returning("*")) as TUserActions[];
      return UserAction.restore(row);
    } catch (error) {
      throw new DatabaseError({ error, name: "Create user action" });
    }
  }
}
