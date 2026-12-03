import { TableName, TLdapGroupMaps } from "@app/db/schemas";
import { TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseErrorCode } from "@app/lib/error-codes";
import { DatabaseError } from "@app/lib/errors";
import { hasPostgresErrorCode } from "@app/lib/errors/postgres";

import { LdapGroupMap } from "../models/ldap-group-map";
import { TLdapGroupMapStore, TLdapGroupMapWithGroup } from "../services/dependencies";

export class LdapGroupMapStore implements TLdapGroupMapStore {
  constructor(private readonly connection: TStoreConnection) {}

  async listByConfigId(ldapConfigId: string, options?: TReadOptions): Promise<LdapGroupMap[]> {
    try {
      const rows = (await this.connection
        .reader(options)(TableName.LdapGroupMap)
        .where({ ldapConfigId })) as TLdapGroupMaps[];
      return rows.map((row) => LdapGroupMap.restore(row));
    } catch (error) {
      throw new DatabaseError({ error, name: "ListLdapGroupMaps" });
    }
  }

  // Reads `groups`, which Identity Groups owns, for the name and slug shown beside each map (declared in AGENTS.md).
  async listWithGroupsByConfigId(ldapConfigId: string, options?: TReadOptions): Promise<TLdapGroupMapWithGroup[]> {
    try {
      const rows = (await this.connection
        .reader(options)(TableName.LdapGroupMap)
        .join(TableName.Groups, `${TableName.LdapGroupMap}.groupId`, `${TableName.Groups}.id`)
        .where(`${TableName.LdapGroupMap}.ldapConfigId`, ldapConfigId)
        .select(
          `${TableName.LdapGroupMap}.id`,
          `${TableName.LdapGroupMap}.ldapConfigId`,
          `${TableName.LdapGroupMap}.ldapGroupCN`,
          `${TableName.Groups}.id as groupId`,
          `${TableName.Groups}.name as groupName`,
          `${TableName.Groups}.slug as groupSlug`
        )) as (Omit<TLdapGroupMaps, "groupId"> & { groupId: string; groupName: string; groupSlug: string })[];
      return rows.map((row) => ({
        id: row.id,
        ldapConfigId: row.ldapConfigId,
        ldapGroupCN: row.ldapGroupCN,
        group: { id: row.groupId, name: row.groupName, slug: row.groupSlug }
      }));
    } catch (error) {
      throw new DatabaseError({ error, name: "ListLdapGroupMapsWithGroups" });
    }
  }

  async insert(map: LdapGroupMap): Promise<LdapGroupMap | null> {
    try {
      const [row] = await this.connection
        .writer()<TLdapGroupMaps>(TableName.LdapGroupMap)
        .insert(map.toJSON())
        .returning("*");
      return LdapGroupMap.restore(row);
    } catch (error) {
      if (hasPostgresErrorCode(error, DatabaseErrorCode.UniqueViolation)) return null;
      throw new DatabaseError({ error, name: "CreateLdapGroupMap" });
    }
  }

  async delete({ ldapConfigId, id }: { ldapConfigId: string; id: string }): Promise<LdapGroupMap | null> {
    try {
      const [row] = await this.connection
        .writer()<TLdapGroupMaps>(TableName.LdapGroupMap)
        .where({ ldapConfigId, id })
        .delete()
        .returning("*");
      return row ? LdapGroupMap.restore(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "DeleteLdapGroupMap" });
    }
  }
}
