import { TableName, TAuthTokens } from "@app/db/schemas";
import { TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseError } from "@app/lib/errors";

import { OneTimeToken } from "../models/one-time-token";
import { TNewOneTimeToken, TOneTimeTokenKey, TOneTimeTokenStore } from "../services/dependencies";

const byKey = ({ type, userId, orgId }: TOneTimeTokenKey) => ({ type, userId, orgId });

export class OneTimeTokenStore implements TOneTimeTokenStore {
  constructor(private readonly connection: TStoreConnection) {}

  async find(key: TOneTimeTokenKey, options?: TReadOptions): Promise<OneTimeToken | null> {
    try {
      const row = (await this.connection.reader(options)(TableName.AuthTokens).where(byKey(key)).first()) as
        | TAuthTokens
        | undefined;
      return row ? OneTimeToken.restore(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find one-time token" });
    }
  }

  async insertMany(tokens: TNewOneTimeToken[]): Promise<void> {
    if (!tokens.length) return;
    try {
      await this.connection
        .writer()(TableName.AuthTokens)
        .insert(
          tokens.map(({ type, userId, orgId, tokenHash, expiresAt, triesLeft, aliasId, payload }) => ({
            type,
            userId,
            orgId,
            tokenHash,
            expiresAt,
            triesLeft,
            aliasId,
            payload
          }))
        );
    } catch (error) {
      throw new DatabaseError({ error, name: "Insert one-time tokens" });
    }
  }

  async delete(key: TOneTimeTokenKey): Promise<OneTimeToken[]> {
    try {
      const rows = (await this.connection
        .writer()(TableName.AuthTokens)
        .where(byKey(key))
        .delete()
        .returning("*")) as TAuthTokens[];
      return rows.map((row) => OneTimeToken.restore(row));
    } catch (error) {
      throw new DatabaseError({ error, name: "Delete one-time token" });
    }
  }

  async deleteMany(keys: (TOneTimeTokenKey & { orgId: string })[]): Promise<void> {
    if (!keys.length) return;
    try {
      await this.connection
        .writer()(TableName.AuthTokens)
        .whereIn(
          ["type", "userId", "orgId"],
          keys.map(({ type, userId, orgId }) => [type, userId, orgId])
        )
        .delete();
    } catch (error) {
      throw new DatabaseError({ error, name: "Delete one-time tokens" });
    }
  }

  async decrementTries(key: TOneTimeTokenKey): Promise<void> {
    try {
      await this.connection.writer()(TableName.AuthTokens).where(byKey(key)).decrement("triesLeft", 1);
    } catch (error) {
      throw new DatabaseError({ error, name: "Decrement one-time token tries" });
    }
  }
}
