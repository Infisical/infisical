import { TableName, TUserActions } from "@app/db/schemas";
import { TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseError } from "@app/lib/errors";

import { TUserActionStore } from "../services/dependencies";

// Onboarding milestones a user has passed, one row per action name.
export class UserActionStore implements TUserActionStore {
  constructor(private readonly connection: TStoreConnection) {}

  async find(
    { userId, action }: { userId: string; action: string },
    options?: TReadOptions
  ): Promise<TUserActions | null> {
    try {
      const row = (await this.connection.reader(options)(TableName.UserAction).where({ userId, action }).first()) as
        | TUserActions
        | undefined;
      return row ?? null;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find one user action" });
    }
  }

  async insert({ userId, action }: { userId: string; action: string }): Promise<TUserActions> {
    try {
      const [row] = (await this.connection
        .writer()(TableName.UserAction)
        .insert({ userId, action })
        .returning("*")) as TUserActions[];
      return row;
    } catch (error) {
      throw new DatabaseError({ error, name: "Create user action" });
    }
  }
}
