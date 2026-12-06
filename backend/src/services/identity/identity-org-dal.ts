import { Knex } from "knex";

import { TDbClient } from "@app/db";
import { AccessScope, ProjectType, ProjectVersion, TableName } from "@app/db/schemas";
import { DatabaseError } from "@app/lib/errors";

// Org identity listing moved to the Machine Identities domain (IdentityListingStore).
export type TIdentityOrgDALFactory = ReturnType<typeof identityOrgDALFactory>;

export const identityOrgDALFactory = (db: TDbClient) => {
  const countSecretManagerProjectIdentities = async (orgId: string, tx?: Knex) => {
    try {
      const conn = tx || db.replicaNode();

      const projectIdentities = conn(TableName.Membership)
        .where(`${TableName.Membership}.scope`, AccessScope.Project)
        .where(`${TableName.Membership}.isActive`, true)
        .join(TableName.Project, `${TableName.Membership}.scopeProjectId`, `${TableName.Project}.id`)
        .where(`${TableName.Project}.orgId`, orgId)
        .where(`${TableName.Project}.type`, ProjectType.SecretManager)
        .where(`${TableName.Project}.version`, ProjectVersion.V3)
        .whereNull(`${TableName.Project}.deleteAfter`)
        .leftJoin(
          TableName.IdentityGroupMembership,
          `${TableName.IdentityGroupMembership}.groupId`,
          `${TableName.Membership}.actorGroupId`
        )
        .select(
          db.raw(`coalesce(??, ??) as "identityId"`, [
            `${TableName.Membership}.actorIdentityId`,
            `${TableName.IdentityGroupMembership}.identityId`
          ])
        );

      const count = await conn(TableName.Identity)
        .whereIn(`${TableName.Identity}.id`, projectIdentities)
        .countDistinct<{ count: string }[]>(`${TableName.Identity}.id as count`)
        .first();

      return Number(count?.count ?? 0);
    } catch (error) {
      throw new DatabaseError({ error, name: "countSecretManagerProjectIdentities" });
    }
  };

  return { countSecretManagerProjectIdentities };
};
