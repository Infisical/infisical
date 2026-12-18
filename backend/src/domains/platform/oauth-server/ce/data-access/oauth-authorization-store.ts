import { Knex } from "knex";

import { TableName, TOauthAuthorizations } from "@app/db/schemas";
import { toCount, TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseErrorCode } from "@app/lib/error-codes";
import { DatabaseError } from "@app/lib/errors";
import { hasPostgresErrorCode } from "@app/lib/errors/postgres";
import { sanitizeSqlLikeString } from "@app/lib/fn/string";

import { AuthorizationClient } from "../models/authorization-client";
import { OauthAuthorization, OauthAuthorizationResource } from "../models/oauth-authorization";
import { TOauthConnectionView, TOauthAuthorizationStore } from "../services/dependencies";

const selectRow = (knex: Knex, query: Knex.QueryBuilder) =>
  query
    .join(TableName.AuthTokenSession, `${TableName.AuthTokenSession}.id`, `${TableName.OauthAuthorization}.sessionId`)
    .join(TableName.Users, `${TableName.Users}.id`, `${TableName.AuthTokenSession}.userId`)
    .select(
      knex.ref("sessionId").withSchema(TableName.OauthAuthorization).as("id"),
      knex.ref("clientName").withSchema(TableName.OauthAuthorization),
      knex.ref("scopes").withSchema(TableName.OauthAuthorization),
      knex.ref("userAgent").withSchema(TableName.AuthTokenSession).as("sessionUserAgent"),
      knex.ref("createdAt").withSchema(TableName.AuthTokenSession),
      knex.ref("lastUsed").withSchema(TableName.AuthTokenSession).as("lastUsedAt"),
      knex.ref("id").withSchema(TableName.Users).as("userId"),
      knex.ref("email").withSchema(TableName.Users),
      knex.ref("username").withSchema(TableName.Users),
      knex.ref("firstName").withSchema(TableName.Users),
      knex.ref("lastName").withSchema(TableName.Users)
    );

export class OauthAuthorizationStore implements TOauthAuthorizationStore {
  constructor(private readonly connection: TStoreConnection) {}

  async insert(authorization: OauthAuthorization): Promise<void> {
    try {
      await this.connection.writer()(TableName.OauthAuthorization).insert(authorization.toJSON());
    } catch (error) {
      throw new DatabaseError({ error, name: "InsertOauthAuthorization" });
    }
  }

  async insertIfMissing(authorization: OauthAuthorization): Promise<boolean> {
    try {
      await this.connection
        .writer()(TableName.OauthAuthorization)
        .insert(authorization.toJSON())
        .onConflict("sessionId")
        .ignore();
      return true;
    } catch (error) {
      if (hasPostgresErrorCode(error, DatabaseErrorCode.ForeignKeyViolation)) return false;
      throw new DatabaseError({ error, name: "InsertOauthAuthorizationIfMissing" });
    }
  }

  async findByOrg(
    {
      orgId,
      resource,
      search,
      offset,
      limit
    }: { orgId: string; resource: OauthAuthorizationResource; search?: string; offset: number; limit: number },
    options?: TReadOptions
  ): Promise<{ authorizations: TOauthConnectionView[]; totalCount: number }> {
    try {
      const knex = this.connection.reader(options);
      const query = selectRow(
        knex,
        knex(TableName.OauthAuthorization)
          .where(`${TableName.OauthAuthorization}.orgId`, orgId)
          .where(`${TableName.OauthAuthorization}.resource`, resource)
      )
        .select(knex.raw("COUNT(*) OVER() AS total_count"))
        .orderBy(`${TableName.AuthTokenSession}.lastUsed`, "desc")
        .orderBy(`${TableName.OauthAuthorization}.sessionId`, "asc")
        .offset(offset)
        .limit(limit);

      if (search) {
        const pattern = `%${sanitizeSqlLikeString(search)}%`;
        void query.where((qb) => {
          void qb
            .whereILike(`${TableName.Users}.email`, pattern)
            .orWhereILike(`${TableName.Users}.username`, pattern)
            .orWhereRaw(`CONCAT_WS(' ', ??, ??) ILIKE ?`, [
              `${TableName.Users}.firstName`,
              `${TableName.Users}.lastName`,
              pattern
            ])
            .orWhereILike(`${TableName.OauthAuthorization}.clientName`, pattern)
            // Anchored after the label's prefix, so only the client ID is searched.
            .orWhereILike(
              `${TableName.AuthTokenSession}.userAgent`,
              `${sanitizeSqlLikeString(AuthorizationClient.SESSION_USER_AGENT_PREFIX)}${pattern}`
            );
        });
      }

      const rows = (await query) as (TOauthConnectionView & { total_count: string })[];
      return {
        authorizations: rows.map(({ total_count: _, ...row }) => row),
        totalCount: toCount(rows[0]?.total_count)
      };
    } catch (error) {
      throw new DatabaseError({ error, name: "FindOauthAuthorizationsByOrg" });
    }
  }

  async findOneInOrg(
    { orgId, sessionId, resource }: { orgId: string; sessionId: string; resource: OauthAuthorizationResource },
    options?: TReadOptions
  ): Promise<OauthAuthorization | null> {
    try {
      const row = (await this.connection
        .reader(options)(TableName.OauthAuthorization)
        .where({ orgId, sessionId, resource })
        .first()) as TOauthAuthorizations | undefined;
      return row
        ? OauthAuthorization.restore({
            sessionId: row.sessionId,
            orgId: row.orgId,
            clientName: row.clientName,
            scopes: row.scopes ?? [],
            resource: row.resource as OauthAuthorizationResource
          })
        : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "FindOauthAuthorizationInOrg" });
    }
  }

  async findBySessionId(sessionId: string, options?: TReadOptions): Promise<OauthAuthorization | null> {
    try {
      const row = (await this.connection.reader(options)(TableName.OauthAuthorization).where({ sessionId }).first()) as
        | TOauthAuthorizations
        | undefined;
      return row
        ? OauthAuthorization.restore({
            sessionId: row.sessionId,
            orgId: row.orgId,
            clientName: row.clientName,
            scopes: row.scopes ?? [],
            resource: row.resource as OauthAuthorizationResource
          })
        : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "FindOauthAuthorizationBySessionId" });
    }
  }

  async listRecordedSessionIds(sessionIds: string[], options?: TReadOptions): Promise<string[]> {
    if (!sessionIds.length) return [];
    try {
      const rows = (await this.connection
        .reader(options)(TableName.OauthAuthorization)
        .whereIn("sessionId", sessionIds)
        .select("sessionId")) as { sessionId: string }[];
      return rows.map(({ sessionId }) => sessionId);
    } catch (error) {
      throw new DatabaseError({ error, name: "ListRecordedOauthSessionIds" });
    }
  }
}
