import { TableName, TLdapGroupMaps } from "@app/db/schemas";
import { toCount, TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseErrorCode } from "@app/lib/error-codes";
import { DatabaseError } from "@app/lib/errors";
import { hasPostgresErrorCode } from "@app/lib/errors/postgres";

import { LdapGroupMap } from "../models/ldap-group-map";
import { TLdapGroupMapStore } from "../services/dependencies";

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

  async countByConfigId(ldapConfigId: string, options?: TReadOptions): Promise<number> {
    try {
      const result = await this.connection
        .reader(options)(TableName.LdapGroupMap)
        .where({ ldapConfigId })
        .count({ count: "id" })
        .first();
      return toCount(result?.count);
    } catch (error) {
      throw new DatabaseError({ error, name: "CountLdapGroupMaps" });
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
