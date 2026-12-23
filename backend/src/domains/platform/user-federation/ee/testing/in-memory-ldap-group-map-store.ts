import { TLdapGroupMaps } from "@app/db/schemas";

import { LdapGroupMap } from "../models/ldap-group-map";
import { TLdapGroupMapStore } from "../services/dependencies";

export class InMemoryLdapGroupMapStore implements TLdapGroupMapStore {
  private rows: TLdapGroupMaps[] = [];

  async listByConfigId(ldapConfigId: string): Promise<LdapGroupMap[]> {
    return this.rows.filter((row) => row.ldapConfigId === ldapConfigId).map((row) => LdapGroupMap.restore(row));
  }

  async countByConfigId(ldapConfigId: string): Promise<number> {
    return this.rows.filter((row) => row.ldapConfigId === ldapConfigId).length;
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
