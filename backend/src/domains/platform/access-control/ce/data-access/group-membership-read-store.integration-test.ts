import { poolStoreConnection } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";

import { describeGroupMembershipReadStoreContract } from "../testing/group-membership-read-store-contract";
import { KnexGrantSeeder } from "../testing/knex-grant-seeder";
import { MembershipStore } from "./membership-store";

describe("MembershipStore group membership reads on Postgres", () => {
  const h = setupIntegration();

  describeGroupMembershipReadStoreContract("postgres", async () => ({
    store: new MembershipStore(poolStoreConnection(h.db)),
    seed: new KnexGrantSeeder(h.db),
    newOrg: async () => (await h.factories.organization()).id,
    newProject: async (orgId) => (await h.factories.project({ orgId, environments: [] })).project.id
  }));
});
