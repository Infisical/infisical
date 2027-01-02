import { TableName } from "@app/db/schemas";
import { toCount, TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseError } from "@app/lib/errors";

import { TUserFederationInstanceCounts, TUserFederationInstanceCountStore } from "../services/dependencies";

export class UserFederationInstanceCountStore implements TUserFederationInstanceCountStore {
  constructor(private readonly connection: TStoreConnection) {}

  async getInstanceCounts(options?: TReadOptions): Promise<TUserFederationInstanceCounts> {
    try {
      const knex = this.connection.reader(options);
      const [samlConfigs, oidcConfigs, ldapConfigs, scimTokens] = await Promise.all(
        [TableName.SamlConfig, TableName.OidcConfig, TableName.LdapConfig, TableName.ScimToken].map(async (table) => {
          const row = await knex(table).count().first();
          return toCount(row?.count);
        })
      );
      return { samlConfigs, oidcConfigs, ldapConfigs, scimTokens };
    } catch (error) {
      throw new DatabaseError({ error, name: "GetUserFederationInstanceCounts" });
    }
  }
}
