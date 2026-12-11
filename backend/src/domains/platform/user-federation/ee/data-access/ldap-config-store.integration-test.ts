import { poolStoreConnection } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";

import { describeLdapConfigStoreContract } from "../testing/ldap-config-store-contract";
import { LdapConfigStore } from "./ldap-config-store";

describe("LdapConfigStore", () => {
  const h = setupIntegration();

  describeLdapConfigStoreContract("postgres", async () => ({
    ldapConfigStore: new LdapConfigStore(poolStoreConnection(h.db, () => h.db)),
    newOrg: async () => (await h.factories.organization()).id
  }));
});
