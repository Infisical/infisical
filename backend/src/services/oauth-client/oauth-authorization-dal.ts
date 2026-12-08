import { Knex } from "knex";

import { TDbClient } from "@app/db";
import { AccessScope, OrgMembershipStatus, TableName, TOauthAuthorizationsInsert } from "@app/db/schemas";
import { DatabaseErrorCode } from "@app/lib/error-codes/database";
import { DatabaseError } from "@app/lib/errors";
import { hasPostgresErrorCode } from "@app/lib/errors/postgres";
import { sanitizeSqlLikeString } from "@app/lib/fn/string";
import { ormify } from "@app/lib/knex";

import { getOauthClientSessionUserAgent } from "./oauth-client-fns";

export type TOauthAuthorizationDALFactory = ReturnType<typeof oauthAuthorizationDALFactory>;

export type TOauthAuthorizationRow = {
  id: string;
  clientName: string;
  scopes: string[] | null;
  sessionUserAgent: string | null;
  createdAt: Date;
  lastUsedAt: Date;
  userId: string;
  email: string | null;
  username: string;
  firstName: string | null;
  lastName: string | null;
  isOrgMember: boolean;
};

export const oauthAuthorizationDALFactory = (db: TDbClient) => {
  const oauthAuthorizationOrm = ormify(db, TableName.OauthAuthorization);

  const $isOrgMember = (knex: Knex) => {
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
    // The same rule as assertActiveOrgMembership, which every token passes: an accepted membership, direct or through a
    // group, that is active, where a direct one decides over the groups.
    return knex.raw(
      `CASE WHEN EXISTS (${direct.sql}) THEN EXISTS (${direct.sql} AND m."isActive") ELSE EXISTS (${viaGroup.sql} AND m."isActive") END AS "isOrgMember"`,
      [...direct.bindings, ...direct.bindings, ...viaGroup.bindings]
    );
  };

  const $selectRow = (knex: Knex, query: Knex.QueryBuilder) =>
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
        $isOrgMember(knex)
      );

  // Returns false when the session or org was deleted after the caller read it, so the caller can refuse the grant
  // instead of answering with a server error.
  const insertIfMissing = async (row: TOauthAuthorizationsInsert, tx?: Knex) => {
    try {
      await (tx || db)(TableName.OauthAuthorization).insert(row).onConflict("sessionId").ignore();
      return true;
    } catch (error) {
      if (hasPostgresErrorCode(error, DatabaseErrorCode.ForeignKeyViolation)) return false;
      throw new DatabaseError({ error, name: "InsertOauthAuthorizationIfMissing" });
    }
  };

  const findByOrg = async (
    {
      orgId,
      resource,
      search,
      offset,
      limit
    }: { orgId: string; resource: string; search?: string; offset: number; limit: number },
    tx?: Knex
  ) => {
    try {
      // From the primary: an admin reloads this list right after revoking a connection, and a replica that hasn't caught up
      // would show the revoked one again.
      const knex = tx || db;
      const query = $selectRow(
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
              `${sanitizeSqlLikeString(getOauthClientSessionUserAgent(""))}${pattern}`
            );
        });
      }

      const rows = (await query) as (TOauthAuthorizationRow & { total_count: string })[];
      return {
        authorizations: rows.map(({ total_count: _, ...row }) => row),
        totalCount: rows.length ? Number(rows[0].total_count) : 0
      };
    } catch (error) {
      throw new DatabaseError({ error, name: "FindOauthAuthorizationsByOrg" });
    }
  };

  // Read from the primary so a connection made a moment ago can be revoked.
  const findOneInOrg = async (
    { orgId, sessionId, resource }: { orgId: string; sessionId: string; resource: string },
    tx?: Knex
  ) => {
    try {
      const knex = tx || db;
      const row: unknown = await $selectRow(
        knex,
        knex(TableName.OauthAuthorization)
          .where(`${TableName.OauthAuthorization}.orgId`, orgId)
          .where(`${TableName.OauthAuthorization}.sessionId`, sessionId)
          .where(`${TableName.OauthAuthorization}.resource`, resource)
      ).first();
      return row as TOauthAuthorizationRow | undefined;
    } catch (error) {
      throw new DatabaseError({ error, name: "FindOauthAuthorizationInOrg" });
    }
  };

  return { ...oauthAuthorizationOrm, insertIfMissing, findByOrg, findOneInOrg };
};
