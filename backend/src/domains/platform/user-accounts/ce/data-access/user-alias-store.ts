import { TableName, TUserAliases } from "@app/db/schemas";
import { TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { StateConflictError } from "@app/domains/lib/errors";
import { DatabaseErrorCode } from "@app/lib/error-codes";
import { DatabaseError } from "@app/lib/errors";
import { hasPostgresErrorCode } from "@app/lib/errors/postgres";

import { ORG_SCOPED_USER_ALIAS_TYPES, UserAlias } from "../models/user-alias";
import { TUserAliasStore } from "../services/dependencies";

const aliasTaken = () => new StateConflictError({ message: "This identity provider account is already linked" });

// `user_aliases`: the user's identities at identity providers.
export class UserAliasStore implements TUserAliasStore {
  constructor(private readonly connection: TStoreConnection) {}

  async deleteByUserId(userId: string): Promise<void> {
    try {
      await this.connection.writer()(TableName.UserAliases).where({ userId }).delete();
    } catch (error) {
      throw new DatabaseError({ error, name: "Delete user aliases by user" });
    }
  }

  async deleteInOrg({ userIds, orgId }: { userIds: string[]; orgId: string }): Promise<void> {
    if (!userIds.length) return;
    try {
      await this.connection.writer()(TableName.UserAliases).where({ orgId }).whereIn("userId", userIds).delete();
    } catch (error) {
      throw new DatabaseError({ error, name: "Delete user aliases in org" });
    }
  }

  async findByExternalId(
    { externalId, aliasType, orgId }: { externalId: string; aliasType: string; orgId?: string },
    options?: TReadOptions
  ): Promise<UserAlias | null> {
    try {
      const row = (await this.connection
        .reader(options)(TableName.UserAliases)
        .where({ externalId, aliasType, ...(orgId !== undefined ? { orgId } : {}) })
        .first()) as TUserAliases | undefined;
      return row ? UserAlias.restore(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find user alias by external id" });
    }
  }

  async findOfUser({ id, userId }: { id: string; userId: string }, options?: TReadOptions): Promise<UserAlias | null> {
    try {
      const row = (await this.connection.reader(options)(TableName.UserAliases).where({ id, userId }).first()) as
        | TUserAliases
        | undefined;
      return row ? UserAlias.restore(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find user alias of user" });
    }
  }

  async findAnyByUserId(userId: string, options?: TReadOptions): Promise<UserAlias | null> {
    try {
      const row = (await this.connection.reader(options)(TableName.UserAliases).where({ userId }).first()) as
        | TUserAliases
        | undefined;
      return row ? UserAlias.restore(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find user alias by user" });
    }
  }

  async listBySsoExternalIds(
    { externalIds, orgIds }: { externalIds: string[]; orgIds: string[] },
    options?: TReadOptions
  ): Promise<UserAlias[]> {
    if (!externalIds.length || !orgIds.length) return [];
    try {
      const rows = (await this.connection
        .reader(options)(TableName.UserAliases)
        .whereIn("externalId", externalIds)
        .whereIn("aliasType", [...ORG_SCOPED_USER_ALIAS_TYPES])
        .whereIn("orgId", orgIds)) as TUserAliases[];
      return rows.map((row) => UserAlias.restore(row));
    } catch (error) {
      throw new DatabaseError({ error, name: "Find user aliases by SSO external ids" });
    }
  }

  async listTypesByUserId(userId: string, options?: TReadOptions): Promise<string[]> {
    try {
      const rows = (await this.connection
        .reader(options)(TableName.UserAliases)
        .where({ userId })
        .distinct("aliasType")) as Pick<TUserAliases, "aliasType">[];
      return rows.map((row) => row.aliasType);
    } catch (error) {
      throw new DatabaseError({ error, name: "List user alias types" });
    }
  }

  async listVerifiedByUserIds(
    { userIds, aliasType }: { userIds: string[]; aliasType: string },
    options?: TReadOptions
  ): Promise<UserAlias[]> {
    if (!userIds.length) return [];
    try {
      const rows = (await this.connection
        .reader(options)(TableName.UserAliases)
        .where({ aliasType, isEmailVerified: true })
        .whereIn("userId", userIds)) as TUserAliases[];
      return rows.map((row) => UserAlias.restore(row));
    } catch (error) {
      throw new DatabaseError({ error, name: "Find verified user aliases by user ids" });
    }
  }

  async insert(alias: UserAlias): Promise<UserAlias> {
    try {
      const [row] = (await this.connection
        .writer()(TableName.UserAliases)
        .insert(alias.toJSON())
        .returning("*")) as TUserAliases[];
      return UserAlias.restore(row);
    } catch (error) {
      if (hasPostgresErrorCode(error, DatabaseErrorCode.UniqueViolation)) throw aliasTaken();
      throw new DatabaseError({ error, name: "Create user alias" });
    }
  }

  async saveEmailVerified(alias: UserAlias): Promise<UserAlias> {
    const { id, isEmailVerified } = alias.toJSON();
    return this.update(id, { isEmailVerified }, "Save user alias verification");
  }

  async saveEmails(alias: UserAlias): Promise<UserAlias> {
    const { id, emails, isEmailVerified } = alias.toJSON();
    return this.update(id, { emails, isEmailVerified }, "Save user alias emails");
  }

  private async update(id: string, changes: Partial<TUserAliases>, name: string): Promise<UserAlias> {
    try {
      const [row] = (await this.connection
        .writer()(TableName.UserAliases)
        .where({ id })
        .update(changes)
        .returning("*")) as TUserAliases[];
      return UserAlias.restore(row);
    } catch (error) {
      throw new DatabaseError({ error, name });
    }
  }
}
