import { Knex } from "knex";

import { AccessScope, OrgMembershipStatus, TableName } from "@app/db/schemas";
import { toCount, TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseErrorCode } from "@app/lib/error-codes";
import { DatabaseError } from "@app/lib/errors";
import { hasPostgresErrorCode } from "@app/lib/errors/postgres";
import { sanitizeSqlLikeString } from "@app/lib/fn/string";

import { AuthorizationClient } from "../models/authorization-client";
import { OauthAuthorization, OauthAuthorizationResource } from "../models/oauth-authorization";
import { TOauthAuthorizationRow, TOauthAuthorizationStore } from "../services/dependencies";

const isOrgMember = (knex: Knex) => {
  const sessionUserId = `${TableName.AuthTokenSession}.userId`;
  const membership = {
    sql: `SELECT 1 FROM ?? AS m WHERE m.scope = ? AND m."scopeOrgId" = ?? AND (m.status = ? OR m.status IS NULL)`,
    bindings: [
      TableName.Membership,
      AccessScope.Organization,
      `${TableName.OauthAuthorization}.orgId`,
      OrgMembershipStatus.Accepted
    ]
  };
  const direct = {
    sql: `${membership.sql} AND m."actorUserId" = ??`,
    bindings: [...membership.bindings, sessionUserId]
  };
  const viaGroup = {
    sql: `${membership.sql} AND m."actorGroupId" IN (SELECT ugm."groupId" FROM ?? AS ugm WHERE ugm."userId" = ??)`,
    bindings: [...membership.bindings, TableName.UserGroupMembership, sessionUserId]
  };
  // The same rule as the membership check every token passes: an accepted membership, direct or through a group, that
  // is active, where a direct one decides over the groups.
  return knex.raw(
    `CASE WHEN EXISTS (${direct.sql}) THEN EXISTS (${direct.sql} AND m."isActive") ELSE EXISTS (${viaGroup.sql} AND m."isActive") END AS "isOrgMember"`,
    [...direct.bindings, ...direct.bindings, ...viaGroup.bindings]
  );
};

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
      knex.ref("lastName").withSchema(TableName.Users),
      // Listed either way: a removed member's tokens stop working, but their sessions survive and work again if they
      // are added back, so an admin has to be able to see and revoke them.
      isOrgMember(knex)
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
  ): Promise<{ authorizations: TOauthAuthorizationRow[]; totalCount: number }> {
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

      const rows = (await query) as (TOauthAuthorizationRow & { total_count: string })[];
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
  ): Promise<TOauthAuthorizationRow | null> {
    try {
      const knex = this.connection.reader(options);
      const row = (await selectRow(
        knex,
        knex(TableName.OauthAuthorization)
          .where(`${TableName.OauthAuthorization}.orgId`, orgId)
          .where(`${TableName.OauthAuthorization}.sessionId`, sessionId)
          .where(`${TableName.OauthAuthorization}.resource`, resource)
      ).first()) as TOauthAuthorizationRow | undefined;
      return row ?? null;
    } catch (error) {
      throw new DatabaseError({ error, name: "FindOauthAuthorizationInOrg" });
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
