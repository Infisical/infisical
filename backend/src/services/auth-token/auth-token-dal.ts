import { Knex } from "knex";

import { TDbClient } from "@app/db";
import { TableName, TAuthTokens, TAuthTokenSessions } from "@app/db/schemas";
import { DatabaseError } from "@app/lib/errors";
import { ormify } from "@app/lib/knex";

import { TDeleteTokenForUserDALDTO, TListTokenSessionsDTO } from "./auth-token-types";

export type TTokenDALFactory = ReturnType<typeof tokenDALFactory>;

export const REFRESH_ROTATION_DB_TIMEOUT_MS = 5000;

export const tokenDALFactory = (db: TDbClient) => {
  const authOrm = ormify(db, TableName.AuthTokens);

  const findOneTokenSession = async (
    filter: Partial<TAuthTokenSessions>,
    tx?: Knex,
    { readFromPrimary = false, skipMcpSessions = false }: { readFromPrimary?: boolean; skipMcpSessions?: boolean } = {}
  ): Promise<TAuthTokenSessions | undefined> => {
    try {
      const reader = tx || (readFromPrimary ? db : db.replicaNode());
      const query = reader(TableName.AuthTokenSession).where(filter);
      // An MCP connection keeps its session to itself, so revoking the connection can't also end another grant that
      // reused it.
      if (skipMcpSessions) {
        void query.whereNotExists(
          reader(TableName.OauthAuthorization)
            .select(reader.raw("1"))
            .whereRaw("?? = ??", [`${TableName.OauthAuthorization}.sessionId`, `${TableName.AuthTokenSession}.id`])
        );
      }
      const doc = await query.first();
      return doc;
    } catch (error) {
      throw new DatabaseError({ error, name: "FindOneTokenSession" });
    }
  };

  const deleteTokenForUser = async ({
    userId,
    type,
    orgId
  }: TDeleteTokenForUserDALDTO): Promise<TAuthTokens[] | undefined> => {
    try {
      const doc = await db(TableName.AuthTokens).where({ userId, type, orgId }).delete().returning("*");
      return doc;
    } catch (error) {
      throw new DatabaseError({ error, name: "DeleteTokenForUser" });
    }
  };

  // Bulk-deletes tokens for many (type, userId, orgId) tuples in a single query.
  // Used to refresh a batch of tokens without opening one transaction per user.
  // Note: tuples with a null orgId are not matched (composite IN ignores NULL rows).
  const deleteTokensForUsers = async (
    tuples: { type: string; userId: string; orgId: string }[],
    tx?: Knex
  ): Promise<void> => {
    if (!tuples.length) return;
    try {
      await (tx || db)(TableName.AuthTokens)
        .whereIn(
          ["type", "userId", "orgId"],
          tuples.map(({ type, userId, orgId }) => [type, userId, orgId])
        )
        .delete();
    } catch (error) {
      throw new DatabaseError({ error, name: "DeleteTokensForUsers" });
    }
  };

  const decrementTriesField = async ({ userId, type }: TDeleteTokenForUserDALDTO): Promise<void> => {
    try {
      await db(TableName.AuthTokens).where({ userId, type }).decrement("triesLeft", 1);
    } catch (error) {
      throw new DatabaseError({ error, name: "DecrementTriesField" });
    }
  };

  const findTokenSessionsByUser = async ({ userId, offset, limit }: TListTokenSessionsDTO) => {
    try {
      const reader = db.replicaNode();
      const sessions = await reader(TableName.AuthTokenSession)
        .where({ userId })
        .orderBy("lastUsed", "desc")
        // lastUsed is not unique, and without a tiebreaker a session could repeat or go missing between pages.
        .orderBy("id", "asc")
        .offset(offset)
        .limit(limit);

      const [{ count }] = await reader(TableName.AuthTokenSession)
        .where({ userId })
        .count<{ count: string | number }[]>("id as count");

      return { sessions, totalCount: Number(count) };
    } catch (error) {
      throw new DatabaseError({ name: "Find all token session", error });
    }
  };

  const insertTokenSession = async (
    userId: string,
    ip: string,
    userAgent: string,
    tx?: Knex
  ): Promise<TAuthTokenSessions | undefined> => {
    try {
      const [session] = await (tx || db)(TableName.AuthTokenSession)
        .insert({
          userId,
          ip,
          userAgent,
          accessVersion: 1,
          refreshVersion: 1,
          lastUsed: new Date()
        })
        .returning("*");
      return session;
    } catch (error) {
      throw new DatabaseError({ error, name: "InsertTokenSession" });
    }
  };

  const incrementTokenSessionVersion = async (
    userId: string,
    sessionId: string
  ): Promise<TAuthTokenSessions | undefined> => {
    try {
      const [session] = await db(TableName.AuthTokenSession)
        .where({ userId, id: sessionId })
        .increment("accessVersion", 1)
        .increment("refreshVersion", 1)
        .returning("*");
      return session;
    } catch (error) {
      throw new DatabaseError({ error, name: "IncrementTokenSessionVersion" });
    }
  };

  const incrementRefreshVersion = async (
    sessionId: string,
    userId: string,
    expectedRefreshVersion: number
  ): Promise<{ refreshVersion: number; id: string } | undefined> => {
    try {
      return await db.transaction(async (tx) => {
        const timeout = `${REFRESH_ROTATION_DB_TIMEOUT_MS}ms`;
        await tx.raw("select set_config('lock_timeout', ?, true), set_config('statement_timeout', ?, true)", [
          timeout,
          timeout
        ]);
        const [session] = await tx(TableName.AuthTokenSession)
          .where({ id: sessionId, userId, refreshVersion: expectedRefreshVersion })
          .increment("refreshVersion", 1)
          .update({ lastUsed: new Date() })
          .returning(["refreshVersion", "id"]);
        return session;
      });
    } catch (error) {
      throw new DatabaseError({ error, name: "IncrementRefreshVersion" });
    }
  };

  const updateTokenSessionLastUsed = async (sessionId: string, staleBefore: Date) => {
    try {
      await db(TableName.AuthTokenSession)
        .where({ id: sessionId })
        .where("lastUsed", "<", staleBefore)
        .update({ lastUsed: new Date() });
    } catch (error) {
      throw new DatabaseError({ error, name: "UpdateTokenSessionLastUsed" });
    }
  };

  const deleteTokenSession = async (filter: Partial<TAuthTokenSessions>, tx?: Knex) => {
    try {
      const sessions = await (tx || db)(TableName.AuthTokenSession).where(filter).del().returning("*");
      return sessions;
    } catch (error) {
      throw new DatabaseError({ name: "Delete token session", error });
    }
  };

  return {
    ...authOrm,
    findTokenSessionsByUser,
    updateTokenSessionLastUsed,
    deleteTokenForUser,
    deleteTokensForUsers,
    decrementTriesField,
    findOneTokenSession,
    insertTokenSession,
    incrementTokenSessionVersion,
    incrementRefreshVersion,
    deleteTokenSession
  };
};
