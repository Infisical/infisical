import { TableName } from "@app/db/schemas";
import { TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseError } from "@app/lib/errors";

import { TGroupMemberWriteStore, TOrgActors } from "../services/dependencies";

// Writes user_group_membership and identity_group_membership.
export class GroupMemberWriteStore implements TGroupMemberWriteStore {
  constructor(private readonly connection: TStoreConnection) {}

  async removeFromGroupsOwnedByOrgs({ orgIds, userIds, identityIds }: TOrgActors): Promise<void> {
    if (!orgIds.length) return;
    try {
      const knex = this.connection.writer();
      const ownedGroups = () => knex(TableName.Groups).whereIn("orgId", orgIds).select("id");
      if (userIds.length) {
        await knex(TableName.UserGroupMembership).whereIn("userId", userIds).whereIn("groupId", ownedGroups()).delete();
      }
      if (identityIds.length) {
        await knex(TableName.IdentityGroupMembership)
          .whereIn("identityId", identityIds)
          .whereIn("groupId", ownedGroups())
          .delete();
      }
    } catch (error) {
      throw new DatabaseError({ error, name: "Remove actors from groups owned by orgs" });
    }
  }
}
