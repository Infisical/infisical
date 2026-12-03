import { TableName, TGroups } from "@app/db/schemas";
import { poolStoreConnection } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";

import { LdapConfig } from "../models/ldap-config";
import { ldapSettings } from "../testing/ldap-config-store-contract";
import { describeLdapGroupMapStoreContract } from "../testing/ldap-group-map-store-contract";
import { LdapConfigStore } from "./ldap-config-store";
import { LdapGroupMapStore } from "./ldap-group-map-store";

describe("LdapGroupMapStore", () => {
  const h = setupIntegration();

  describeLdapGroupMapStoreContract("postgres", async () => {
    const connection = poolStoreConnection(h.db, () => h.db);
    const ldapConfigStore = new LdapConfigStore(connection);
    return {
      ldapGroupMapStore: new LdapGroupMapStore(connection),
      newConfig: async () => {
        const { id: orgId } = await h.factories.organization();
        const config = await ldapConfigStore.insert(LdapConfig.create({ orgId, ...ldapSettings() }));
        return { orgId, ldapConfigId: config.id };
      },
      newGroup: async (orgId: string, slug: string) => {
        const [group] = (await h.db(TableName.Groups).insert({ orgId, name: slug, slug }).returning("*")) as TGroups[];
        return { id: group.id, name: group.name, slug: group.slug };
      }
    };
  });
});
