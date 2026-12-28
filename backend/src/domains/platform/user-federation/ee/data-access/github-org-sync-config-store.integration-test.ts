import { poolStoreConnection } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";

import { describeGithubOrgSyncConfigStoreContract } from "../testing/github-org-sync-config-store-contract";
import { GithubOrgSyncConfigStore } from "./github-org-sync-config-store";

describe("GithubOrgSyncConfigStore", () => {
  const h = setupIntegration();

  describeGithubOrgSyncConfigStoreContract("postgres", async () => ({
    githubOrgSyncConfigStore: new GithubOrgSyncConfigStore(poolStoreConnection(h.db, () => h.db)),
    newOrg: async () => (await h.factories.organization()).id
  }));
});
