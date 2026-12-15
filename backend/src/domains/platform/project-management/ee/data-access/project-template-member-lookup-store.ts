import { AccessScope, TableName } from "@app/db/schemas";
import { TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseError } from "@app/lib/errors";

import { TProjectTemplateMemberLookupStore } from "../services/dependencies";

// Declared exception: User Accounts, Access Control and Machine Identities don't expose these reads yet.
export class ProjectTemplateMemberLookupStore implements TProjectTemplateMemberLookupStore {
  constructor(private readonly connection: TStoreConnection) {}

  // Any membership status, ghost users excluded.
  private orgUsers(options?: TReadOptions) {
    return this.connection
      .reader(options)(TableName.Membership)
      .where(`${TableName.Membership}.scope`, AccessScope.Organization)
      .whereNotNull(`${TableName.Membership}.actorUserId`)
      .join(TableName.Users, `${TableName.Membership}.actorUserId`, `${TableName.Users}.id`)
      .where(`${TableName.Users}.isGhost`, false)
      .select(`${TableName.Users}.id as userId`, `${TableName.Users}.username`);
  }

  async findOrgUsersByUsernames({ orgId, usernames }: { orgId: string; usernames: string[] }, options?: TReadOptions) {
    if (!usernames.length) return [];
    try {
      return (await this.orgUsers(options)
        .where(`${TableName.Membership}.scopeOrgId`, orgId)
        .whereRaw(`lower(${TableName.Users}.username) = any(?)`, [usernames.map((name) => name.toLowerCase())])) as {
        userId: string;
        username: string;
      }[];
    } catch (error) {
      throw new DatabaseError({ error, name: "FindProjectTemplateOrgUsersByUsername" });
    }
  }

  async findOrgUsersByIds({ orgId, userIds }: { orgId: string; userIds: string[] }, options?: TReadOptions) {
    if (!userIds.length) return [];
    try {
      return (await this.orgUsers(options)
        .where(`${TableName.Membership}.scopeOrgId`, orgId)
        .whereIn(`${TableName.Users}.id`, userIds)) as { userId: string; username: string }[];
    } catch (error) {
      throw new DatabaseError({ error, name: "FindProjectTemplateOrgUsersById" });
    }
  }

  async findOrgGroupsBySlugs({ orgId, slugs }: { orgId: string; slugs: string[] }, options?: TReadOptions) {
    if (!slugs.length) return [];
    try {
      return (await this.connection
        .reader(options)(TableName.Groups)
        .where({ orgId })
        .whereIn("slug", slugs)
        .select("id as groupId", "slug")) as { groupId: string; slug: string }[];
    } catch (error) {
      throw new DatabaseError({ error, name: "FindProjectTemplateOrgGroupsBySlug" });
    }
  }

  async findOrgGroupsByIds({ orgId, groupIds }: { orgId: string; groupIds: string[] }, options?: TReadOptions) {
    if (!groupIds.length) return [];
    try {
      return (await this.connection
        .reader(options)(TableName.Groups)
        .where({ orgId })
        .whereIn("id", groupIds)
        .select("id as groupId", "slug")) as { groupId: string; slug: string }[];
    } catch (error) {
      throw new DatabaseError({ error, name: "FindProjectTemplateOrgGroupsById" });
    }
  }

  async findOrgIdentitiesByIds(
    { orgId, identityIds }: { orgId: string; identityIds: string[] },
    options?: TReadOptions
  ) {
    if (!identityIds.length) return [];
    try {
      return (await this.connection
        .reader(options)(TableName.Identity)
        .where({ orgId })
        .whereIn("id", identityIds)
        .select("id as identityId", "name")) as { identityId: string; name: string }[];
    } catch (error) {
      throw new DatabaseError({ error, name: "FindProjectTemplateOrgIdentitiesById" });
    }
  }
}
