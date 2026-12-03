import { AccessScope, OrgMembershipRole, OrgMembershipStatus, TableName, TScimTokens } from "@app/db/schemas";
import { TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseError } from "@app/lib/errors";
import { isUuidV4 } from "@app/lib/validator/validate-uuid";

import { ScimToken } from "../models/scim-token";
import { TExpiringScimToken, TScimTokenStore } from "../services/dependencies";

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

  // Reads organizations, memberships, membership_roles and users, which other domains own, for who to notify and
  // what to call the org (declared in AGENTS.md).
  async listExpiring(
    { limit, offset }: { limit: number; offset: number },
    options?: TReadOptions
  ): Promise<TExpiringScimToken[]> {
    try {
      const db = this.connection.reader(options);
      const rows = (await db(TableName.ScimToken)
        .leftJoin(TableName.Organization, `${TableName.Organization}.id`, `${TableName.ScimToken}.orgId`)
        .leftJoin(TableName.Membership, `${TableName.Membership}.scopeOrgId`, `${TableName.ScimToken}.orgId`)
        .leftJoin(TableName.MembershipRole, `${TableName.MembershipRole}.membershipId`, `${TableName.Membership}.id`)
        .leftJoin(TableName.Users, `${TableName.Users}.id`, `${TableName.Membership}.actorUserId`)
        .whereRaw(
          `
          (${TableName.ScimToken}."ttlDays" > 0 AND
          (${TableName.ScimToken}."createdAt" + INTERVAL '1 day' * ${TableName.ScimToken}."ttlDays") < NOW() + INTERVAL '7 days' AND
          (${TableName.ScimToken}."createdAt" + INTERVAL '1 day' * ${TableName.ScimToken}."ttlDays") > NOW())
        `
        )
        .where(`${TableName.ScimToken}.expiryNotificationSent`, false)
        .where(`${TableName.Membership}.scope`, AccessScope.Organization)
        .where(`${TableName.MembershipRole}.role`, OrgMembershipRole.Admin)
        .whereNot(`${TableName.Membership}.status`, OrgMembershipStatus.Invited)
        .whereNotNull(`${TableName.Membership}.actorUserId`)
        .where(`${TableName.Users}.isGhost`, false)
        .whereNotNull(`${TableName.Users}.email`)
        .groupBy([`${TableName.ScimToken}.id`, `${TableName.Organization}.name`])
        .select(
          `${TableName.ScimToken}.id`,
          `${TableName.ScimToken}.ttlDays`,
          `${TableName.ScimToken}.description`,
          `${TableName.ScimToken}.orgId`,
          `${TableName.ScimToken}.createdAt`,
          `${TableName.Organization}.name as orgName`,
          db.raw(`array_agg(${TableName.Users}."email") as "adminEmails"`)
        )
        .limit(limit)
        .offset(offset)) as TExpiringScimToken[];
      return rows.map((row) => ({ ...row, ttlDays: Number(row.ttlDays) }));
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
