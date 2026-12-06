import { TExternalGroupOrgRoleMappings } from "@app/db/schemas";

import { ExternalGroupRoleMappings } from "../models/external-group-role-mappings";
import { TExternalGroupRoleMappingStore } from "../services/dependencies";

export class InMemoryExternalGroupRoleMappingStore implements TExternalGroupRoleMappingStore {
  private rows: TExternalGroupOrgRoleMappings[] = [];

  async findByOrgId(orgId: string): Promise<ExternalGroupRoleMappings> {
    return ExternalGroupRoleMappings.restore({ orgId, mappings: this.rows.filter((row) => row.orgId === orgId) });
  }

  async replace({
    current,
    next
  }: {
    current: ExternalGroupRoleMappings;
    next: ExternalGroupRoleMappings;
  }): Promise<ExternalGroupRoleMappings> {
    const { orgId } = current;
    const nextRows = next.toJSON().mappings;
    const nextByName = new Map(nextRows.map((row) => [row.groupName, row]));
    const currentRows = current.toJSON().mappings;
    const currentIds = new Set(currentRows.map((row) => row.id));
    const currentNames = new Set(currentRows.map((row) => row.groupName));

    this.rows = this.rows.filter(
      (row) => row.orgId !== orgId || !currentIds.has(row.id) || nextByName.has(row.groupName)
    );
    const updated = this.rows.flatMap((row) => {
      const replacement = row.orgId === orgId && currentIds.has(row.id) ? nextByName.get(row.groupName) : undefined;
      if (!replacement) return [];
      Object.assign(row, { role: replacement.role, roleId: replacement.roleId ?? null, updatedAt: new Date() });
      return [{ ...row }];
    });
    const inserted = nextRows
      .filter((row) => !currentNames.has(row.groupName))
      .map((row) => ({ ...row, orgId, roleId: row.roleId ?? null }));
    this.rows.push(...inserted.map((row) => ({ ...row })));
    return ExternalGroupRoleMappings.restore({ orgId, mappings: [...updated, ...inserted] });
  }

  async renameGroup({ orgId, from, to }: { orgId: string; from: string; to: string }): Promise<void> {
    this.rows
      .filter((row) => row.orgId === orgId && row.groupName === from)
      .forEach((row) => Object.assign(row, { groupName: to }));
  }

  snapshot(): unknown {
    return this.rows.map((row) => ({ ...row }));
  }

  restore(snapshot: unknown): void {
    this.rows = (snapshot as TExternalGroupOrgRoleMappings[]).map((row) => ({ ...row }));
  }
}
