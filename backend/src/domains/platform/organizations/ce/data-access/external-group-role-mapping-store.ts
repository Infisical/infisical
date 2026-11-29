import { TableName } from "@app/db/schemas";
import { TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseError } from "@app/lib/errors";

import { TExternalGroupRoleMappingStore } from "../services/dependencies";

// Read-only over external_group_org_role_mappings, which User Federation writes (SSO group to org role mappings).
export class ExternalGroupRoleMappingStore implements TExternalGroupRoleMappingStore {
  constructor(private readonly connection: TStoreConnection) {}

  async isRoleMapped({ orgId, roleId }: { orgId: string; roleId: string }, options?: TReadOptions): Promise<boolean> {
    try {
      const row = await this.connection
        .reader(options)(TableName.ExternalGroupOrgRoleMapping)
        .where({ orgId, roleId })
        .first("id");
      return Boolean(row);
    } catch (error) {
      throw new DatabaseError({ error, name: "FindExternalGroupRoleMapping" });
    }
  }
}
