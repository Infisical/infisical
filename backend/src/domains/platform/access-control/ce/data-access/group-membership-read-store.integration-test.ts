import { poolStoreConnection } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";

import { describeGroupMembershipReadStoreContract } from "../testing/group-membership-read-store-contract";
import { KnexGrantSeeder } from "../testing/knex-grant-seeder";
import { GroupMembershipReadStore } from "./group-membership-read-store";

describe("GroupMembershipReadStore on Postgres", () => {
  const h = setupIntegration();

  describeGroupMembershipReadStoreContract("postgres", async () => ({
    store: new GroupMembershipReadStore(poolStoreConnection(h.db)),
    seed: new KnexGrantSeeder(h.db),
    newOrg: async () => (await h.factories.organization()).id,
    newProject: async (orgId) => (await h.factories.project({ orgId, environments: [] })).project.id
  }));
});
