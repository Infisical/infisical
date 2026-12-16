import { TableName, TScimTokens } from "@app/db/schemas";
import { toCount, TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseError } from "@app/lib/errors";
import { isUuidV4 } from "@app/lib/validator/validate-uuid";

import { ScimToken } from "../models/scim-token";
import { TScimTokenStore } from "../services/dependencies";

export class ScimTokenStore implements TScimTokenStore {
  constructor(private readonly connection: TStoreConnection) {}

  async findById(id: string, options?: TReadOptions): Promise<ScimToken | null> {
    if (!isUuidV4(id)) return null;
    try {
      const row = (await this.connection.reader(options)(TableName.ScimToken).where({ id }).first()) as
        | TScimTokens
        | undefined;
      return row ? ScimToken.restore(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "FindScimToken" });
    }
  }

  async listByOrgId(orgId: string, options?: TReadOptions): Promise<ScimToken[]> {
    try {
      const rows = (await this.connection.reader(options)(TableName.ScimToken).where({ orgId })) as TScimTokens[];
      return rows.map((row) => ScimToken.restore(row));
    } catch (error) {
      throw new DatabaseError({ error, name: "ListScimTokens" });
    }
  }

  async countInOrgTree(rootOrgId: string, options?: TReadOptions): Promise<number> {
    try {
      const reader = this.connection.reader(options);
      const result = await reader(TableName.ScimToken)
        .whereIn(
          "orgId",
          reader(TableName.Organization).where("id", rootOrgId).orWhere("rootOrgId", rootOrgId).select("id")
        )
        .count({ count: "id" })
        .first();
      return toCount(result?.count);
    } catch (error) {
      throw new DatabaseError({ error, name: "CountScimTokensInOrgTree" });
    }
  }

  async listExpiring(
    { limit, offset }: { limit: number; offset: number },
    options?: TReadOptions
  ): Promise<ScimToken[]> {
    try {
      const rows = (await this.connection
        .reader(options)(TableName.ScimToken)
        .whereRaw(
          `
          ("ttlDays" > 0 AND
          ("createdAt" + INTERVAL '1 day' * "ttlDays") < NOW() + INTERVAL '7 days' AND
          ("createdAt" + INTERVAL '1 day' * "ttlDays") > NOW())
        `
        )
        .where("expiryNotificationSent", false)
        .orderBy("id", "asc")
        .limit(limit)
        .offset(offset)) as TScimTokens[];
      return rows.map((row) => ScimToken.restore(row));
    } catch (error) {
      throw new DatabaseError({ error, name: "ListExpiringScimTokens" });
    }
  }

  async insert(token: ScimToken): Promise<ScimToken> {
    try {
      const [row] = await this.connection
        .writer()<TScimTokens>(TableName.ScimToken)
        .insert(token.toJSON())
        .returning("*");
      return ScimToken.restore(row);
    } catch (error) {
      throw new DatabaseError({ error, name: "CreateScimToken" });
    }
  }

  async markExpiryNotified(ids: string[]): Promise<void> {
    if (!ids.length) return;
    try {
      await this.connection.writer()(TableName.ScimToken).whereIn("id", ids).update({ expiryNotificationSent: true });
    } catch (error) {
      throw new DatabaseError({ error, name: "MarkScimTokenExpiryNotified" });
    }
  }

  async delete(id: string): Promise<ScimToken | null> {
    if (!isUuidV4(id)) return null;
    try {
      const [row] = await this.connection
        .writer()<TScimTokens>(TableName.ScimToken)
        .where({ id })
        .delete()
        .returning("*");
      return row ? ScimToken.restore(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "DeleteScimToken" });
    }
  }
}
