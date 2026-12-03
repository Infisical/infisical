import { poolStoreConnection } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";

import { describeOrgSsoSettingsStoreContract } from "../testing/org-sso-settings-store-contract";
import { OrgSsoSettingsStore } from "./org-sso-settings-store";

describe("OrgSsoSettingsStore", () => {
  const h = setupIntegration();

  describeOrgSsoSettingsStoreContract("postgres", async () => ({
    orgSsoSettingsStore: new OrgSsoSettingsStore(poolStoreConnection(h.db, () => h.db)),
    newOrg: async () => (await h.factories.organization()).id
  }));
});
