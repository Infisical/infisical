import {
  describeGithubOrgSyncConfigStoreContract,
  inMemoryGithubOrgSyncConfigStoreFixture
} from "../testing/github-org-sync-config-store-contract";

describeGithubOrgSyncConfigStoreContract("in memory", inMemoryGithubOrgSyncConfigStoreFixture);
