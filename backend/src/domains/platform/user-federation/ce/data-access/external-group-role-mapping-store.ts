import { TableName, TExternalGroupOrgRoleMappings } from "@app/db/schemas";
import { TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseError } from "@app/lib/errors";

import { ExternalGroupRoleMappings } from "../models/external-group-role-mappings";
import { TExternalGroupRoleMappingStore } from "../services/dependencies";

export class ExternalGroupRoleMappingStore implements TExternalGroupRoleMappingStore {
  constructor(private readonly connection: TStoreConnection) {}

  async findByOrgId(orgId: string, options?: TReadOptions): Promise<ExternalGroupRoleMappings> {
    try {
      const rows = (await this.connection
        .reader(options)(TableName.ExternalGroupOrgRoleMapping)
        .where({ orgId })) as TExternalGroupOrgRoleMappings[];
      return ExternalGroupRoleMappings.restore({ orgId, mappings: rows });
    } catch (error) {
      throw new DatabaseError({ error, name: "FindExternalGroupOrgRoleMappings" });
    }
  }

  async replace({
    current,
    next
  }: {
    current: ExternalGroupRoleMappings;
    next: ExternalGroupRoleMappings;
  }): Promise<ExternalGroupRoleMappings> {
    const { orgId } = current;
    const currentRows = current.toJSON().mappings;
    const nextRows = next.toJSON().mappings;
    const nextByName = new Map(nextRows.map((row) => [row.groupName, row]));
    const currentNames = new Set(currentRows.map((row) => row.groupName));

    const toDelete = currentRows.filter((row) => !nextByName.has(row.groupName)).map((row) => row.id);
    const toUpdate = currentRows.flatMap((row) => {
      const replacement = nextByName.get(row.groupName);
      return replacement ? [{ id: row.id, role: replacement.role, roleId: replacement.roleId ?? null }] : [];
    });
    const toInsert = nextRows
      .filter((row) => !currentNames.has(row.groupName))
      .map(({ id, groupName, role, roleId }) => ({ id, orgId, groupName, role, roleId: roleId ?? null }));

    try {
      const writer = this.connection.writer();
      if (toDelete.length) {
        await writer(TableName.ExternalGroupOrgRoleMapping).where({ orgId }).whereIn("id", toDelete).delete();
      }
      const updated: TExternalGroupOrgRoleMappings[] = [];
      for (const { id, role, roleId } of toUpdate) {
        // eslint-disable-next-line no-await-in-loop
        const [row] = (await writer(TableName.ExternalGroupOrgRoleMapping)
          .where({ id, orgId })
          .update({ role, roleId })
          .returning("*")) as TExternalGroupOrgRoleMappings[];
        if (row) updated.push(row);
      }
      const inserted = toInsert.length
        ? ((await writer(TableName.ExternalGroupOrgRoleMapping)
            .insert(toInsert)
            .returning("*")) as TExternalGroupOrgRoleMappings[])
        : [];
      return ExternalGroupRoleMappings.restore({ orgId, mappings: [...updated, ...inserted] });
    } catch (error) {
      throw new DatabaseError({ error, name: "ReplaceExternalGroupOrgRoleMappings" });
    }
  }

  async renameGroup({ orgId, from, to }: { orgId: string; from: string; to: string }): Promise<void> {
    try {
      await this.connection
        .writer()(TableName.ExternalGroupOrgRoleMapping)
        .where({ orgId, groupName: from })
        .update({ groupName: to });
    } catch (error) {
      throw new DatabaseError({ error, name: "RenameExternalGroupOrgRoleMapping" });
    }
  }
}
