import knex from "knex";

import { TableName, TAuthTokenSessions } from "@app/db/schemas";
import { TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { DependencyTimeoutError } from "@app/domains/lib/errors";
import { DatabaseErrorCode } from "@app/lib/error-codes";
import { DatabaseError } from "@app/lib/errors";
import { hasPostgresErrorCode } from "@app/lib/errors/postgres";

import { Session } from "../models/session";
import { TSessionDevice, TSessionKey, TSessionStore } from "../services/dependencies";

// Bounds both the row lock wait and the update. KeyStoreTtls.RefreshTokenGracePendingInSeconds outlives it plus the
// pool's acquire timeout, so the pending grace entry is still there when the new version commits.
export const REFRESH_ROTATION_DB_TIMEOUT_MS = 5000;

const isTimeout = (error: unknown) =>
  hasPostgresErrorCode(error, DatabaseErrorCode.LockNotAvailable) ||
  hasPostgresErrorCode(error, DatabaseErrorCode.QueryCanceled) ||
  error instanceof knex.KnexTimeoutError;

export class SessionStore implements TSessionStore {
  constructor(private readonly connection: TStoreConnection) {}

  async findById({ id, userId }: TSessionKey, options?: TReadOptions): Promise<Session | null> {
    try {
      const row = (await this.connection.reader(options)(TableName.AuthTokenSession).where({ id, userId }).first()) as
        | TAuthTokenSessions
        | undefined;
      return row ? Session.restore(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "FindOneTokenSession" });
    }
  }

  async findByIdForAnyUser(id: string, options?: TReadOptions): Promise<Session | null> {
    try {
      const row = (await this.connection.reader(options)(TableName.AuthTokenSession).where({ id }).first()) as
        | TAuthTokenSessions
        | undefined;
      return row ? Session.restore(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "FindTokenSessionById" });
    }
  }

  async findByDevice({ userId, ip, userAgent }: TSessionDevice, options?: TReadOptions): Promise<Session | null> {
    try {
      const row = (await this.connection
        .reader(options)(TableName.AuthTokenSession)
        .where({ userId, ip, userAgent })
        .first()) as TAuthTokenSessions | undefined;
      return row ? Session.restore(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "FindOneTokenSession" });
    }
  }

  async pageByDevice(
    { userId, ip, userAgent }: TSessionDevice,
    { afterId, limit }: { afterId?: string; limit: number },
    options?: TReadOptions
  ): Promise<Session[]> {
    try {
      const query = this.connection
        .reader(options)(TableName.AuthTokenSession)
        .where({ userId, ip, userAgent })
        .orderBy("id", "asc")
        .limit(limit);
      if (afterId) void query.where("id", ">", afterId);
      const rows = (await query) as TAuthTokenSessions[];
      return rows.map((row) => Session.restore(row));
    } catch (error) {
      throw new DatabaseError({ error, name: "PageTokenSessionsByDevice" });
    }
  }

  async listByUser(userId: string, options?: TReadOptions): Promise<Session[]> {
    try {
      const rows = (await this.connection
        .reader(options)(TableName.AuthTokenSession)
        .where({ userId })
        .orderBy("lastUsed", "desc")) as TAuthTokenSessions[];
      return rows.map((row) => Session.restore(row));
    } catch (error) {
      throw new DatabaseError({ error, name: "Find all token session" });
    }
  }

  async pageByUser(
    userId: string,
    { offset, limit }: { offset: number; limit: number },
    options?: TReadOptions
  ): Promise<{ sessions: Session[]; totalCount: number }> {
    try {
      const reader = this.connection.reader(options);
      const rows = (await reader(TableName.AuthTokenSession)
        .where({ userId })
        .orderBy("lastUsed", "desc")
        // lastUsed is not unique, and without a tiebreaker a session could repeat or go missing between pages.
        .orderBy("id", "asc")
        .offset(offset)
        .limit(limit)) as TAuthTokenSessions[];
      const [{ count }] = await reader(TableName.AuthTokenSession)
        .where({ userId })
        .count<{ count: string | number }[]>("id as count");
      return { sessions: rows.map((row) => Session.restore(row)), totalCount: Number(count) };
    } catch (error) {
      throw new DatabaseError({ error, name: "PageTokenSessionsByUser" });
    }
  }

  async insert({ userId, ip, userAgent }: TSessionDevice): Promise<Session> {
    try {
      const [row] = (await this.connection
        .writer()(TableName.AuthTokenSession)
        .insert({ userId, ip, userAgent, accessVersion: 1, refreshVersion: 1, lastUsed: new Date() })
        .returning("*")) as TAuthTokenSessions[];
      return Session.restore(row);
    } catch (error) {
      throw new DatabaseError({ error, name: "InsertTokenSession" });
    }
  }

  async bumpVersions({ id, userId }: TSessionKey): Promise<Session | null> {
    try {
      const [row] = (await this.connection
        .writer()(TableName.AuthTokenSession)
        .where({ userId, id })
        .increment("accessVersion", 1)
        .increment("refreshVersion", 1)
        .returning("*")) as TAuthTokenSessions[];
      return row ? Session.restore(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "IncrementTokenSessionVersion" });
    }
  }

  async advanceRefreshVersion({
    id,
    userId,
    expectedRefreshVersion
  }: TSessionKey & { expectedRefreshVersion: number }): Promise<{ id: string; refreshVersion: number } | null> {
    try {
      // Its own transaction: set_config(..., true) only lasts until the transaction ends.
      const row = await this.connection.writer().transaction(async (tx) => {
        const timeout = `${REFRESH_ROTATION_DB_TIMEOUT_MS}ms`;
        await tx.raw("select set_config('lock_timeout', ?, true), set_config('statement_timeout', ?, true)", [
          timeout,
          timeout
        ]);
        const [updated] = (await tx(TableName.AuthTokenSession)
          .where({ id, userId, refreshVersion: expectedRefreshVersion })
          .increment("refreshVersion", 1)
          .update({ lastUsed: new Date() })
          .returning(["refreshVersion", "id"])) as { id: string; refreshVersion: number }[];
        return updated;
      });
      return row ?? null;
    } catch (error) {
      if (isTimeout(error)) {
        throw new DependencyTimeoutError({
          message: "Refreshing your session took too long. Try again.",
          cause: error
        });
      }
      throw new DatabaseError({ error, name: "IncrementRefreshVersion" });
    }
  }

  async delete({ userId, id }: { userId: string; id?: string }): Promise<Session[]> {
    try {
      const rows = (await this.connection
        .writer()(TableName.AuthTokenSession)
        .where({ userId, ...(id ? { id } : {}) })
        .del()
        .returning("*")) as TAuthTokenSessions[];
      return rows.map((row) => Session.restore(row));
    } catch (error) {
      throw new DatabaseError({ name: "Delete token session", error });
    }
  }

  async markUsed(id: string, staleBefore: Date): Promise<void> {
    try {
      await this.connection
        .writer()(TableName.AuthTokenSession)
        .where({ id })
        .where("lastUsed", "<", staleBefore)
        .update({ lastUsed: new Date() });
    } catch (error) {
      throw new DatabaseError({ error, name: "UpdateTokenSessionLastUsed" });
    }
  }

  async deleteByUserAgent(userAgent: string): Promise<Session[]> {
    try {
      const rows = (await this.connection
        .writer()(TableName.AuthTokenSession)
        .where({ userAgent })
        .del()
        .returning("*")) as TAuthTokenSessions[];
      return rows.map((row) => Session.restore(row));
    } catch (error) {
      throw new DatabaseError({ name: "Delete token session", error });
    }
  }
}
