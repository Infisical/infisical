import { TLdapGroupMaps } from "@app/db/schemas";

import { LdapGroupMap } from "../models/ldap-group-map";
import { TLdapGroupMapStore, TLdapGroupMapWithGroup } from "../services/dependencies";

type TGroup = { id: string; name: string; slug: string };

export class InMemoryLdapGroupMapStore implements TLdapGroupMapStore {
  private rows: TLdapGroupMaps[] = [];

  // Stands in for the `groups` rows the listing joins; a map whose group is missing isn't listed, as with the join.
  private readonly groups = new Map<string, TGroup>();

  addGroup(group: TGroup): void {
    this.groups.set(group.id, { ...group });
  }

  async listByConfigId(ldapConfigId: string): Promise<LdapGroupMap[]> {
    return this.rows.filter((row) => row.ldapConfigId === ldapConfigId).map((row) => LdapGroupMap.restore(row));
  }

  async listWithGroupsByConfigId(ldapConfigId: string): Promise<TLdapGroupMapWithGroup[]> {
    return this.rows
      .filter((row) => row.ldapConfigId === ldapConfigId && this.groups.has(row.groupId))
      .map(({ id, ldapGroupCN, groupId }) => ({
        id,
        ldapConfigId,
        ldapGroupCN,
        group: { ...(this.groups.get(groupId) as TGroup) }
      }));
  }

  async insert(map: LdapGroupMap): Promise<LdapGroupMap | null> {
    const record = map.toJSON();
    const duplicate = this.rows.some(
      (row) =>
        row.ldapConfigId === record.ldapConfigId &&
        row.ldapGroupCN === record.ldapGroupCN &&
        row.groupId === record.groupId
    );
    if (duplicate) return null;
    this.rows.push(record);
    return LdapGroupMap.restore(record);
  }

  async delete({ ldapConfigId, id }: { ldapConfigId: string; id: string }): Promise<LdapGroupMap | null> {
    const row = this.rows.find((candidate) => candidate.id === id && candidate.ldapConfigId === ldapConfigId);
    if (!row) return null;
    this.rows = this.rows.filter((candidate) => candidate !== row);
    return LdapGroupMap.restore(row);
  }

  snapshot(): unknown {
    return this.rows.map((row) => ({ ...row }));
  }

  restore(snapshot: unknown): void {
    this.rows = (snapshot as TLdapGroupMaps[]).map((row) => ({ ...row }));
  }
}
