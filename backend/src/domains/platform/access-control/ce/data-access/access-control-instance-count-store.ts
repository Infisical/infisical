import { AccessScope, OrgMembershipRole, OrgMembershipStatus, ProjectMembershipRole, TableName } from "@app/db/schemas";
import { toCount, TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseError } from "@app/lib/errors";

import { TAccessControlInstanceCounts, TAccessControlInstanceCountStore } from "../services/dependencies";

const BUILT_IN_ROLE_SLUGS: string[] = [...Object.values(OrgMembershipRole), ...Object.values(ProjectMembershipRole)];

export class AccessControlInstanceCountStore implements TAccessControlInstanceCountStore {
  constructor(private readonly connection: TStoreConnection) {}

  async getInstanceCounts(options?: TReadOptions): Promise<TAccessControlInstanceCounts> {
    try {
      const knex = this.connection.reader(options);
      const [groupRow, projectRoleRow, orgRoleRow, userRows] = await Promise.all([
        knex(TableName.Groups).count().first(),
        knex(TableName.Role).whereNotNull("projectId").whereNotIn("slug", BUILT_IN_ROLE_SLUGS).count().first(),
        knex(TableName.Role).whereNull("projectId").whereNotIn("slug", BUILT_IN_ROLE_SLUGS).count().first(),
        knex(TableName.Membership)
          .select("scopeOrgId")
          .count("* as count")
          .where({ scope: AccessScope.Organization, status: OrgMembershipStatus.Accepted })
          .whereNotNull("actorUserId")
          .groupBy("scopeOrgId") as unknown as Promise<{ scopeOrgId: string; count: string }[]>
      ]);

      return {
        groups: toCount(groupRow?.count),
        customProjectRoles: toCount(projectRoleRow?.count),
        customOrgRoles: toCount(orgRoleRow?.count),
        acceptedUsersByOrg: userRows.map((row) => ({ orgId: row.scopeOrgId, users: toCount(row.count) }))
      };
    } catch (error) {
      throw new DatabaseError({ error, name: "Count AccessControl instance totals" });
    }
  }
}
