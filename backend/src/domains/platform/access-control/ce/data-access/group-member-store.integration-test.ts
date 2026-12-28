import { TableName } from "@app/db/schemas";
import { poolStoreConnection } from "@app/domains/lib/data-access";
import { randomId, setupIntegration } from "@app/domains/lib/testing/integration";

import { describeGroupMemberStoreContract, TGroupMemberStoreFixture } from "../testing/group-member-store-contract";
import { KnexGrantSeeder } from "../testing/knex-grant-seeder";
import { GroupMemberStore } from "./group-member-store";

describe("Group member store on Postgres", () => {
  const h = setupIntegration();

  const postgresFixture = async (): Promise<TGroupMemberStoreFixture> => ({
    groupMemberStore: new GroupMemberStore(poolStoreConnection(h.db, () => h.db)),
    seed: new KnexGrantSeeder(h.db),
    newOrg: async () => (await h.factories.organization()).id,
    newUser: async () => (await h.factories.user()).id,
    newIdentity: async (orgId) => {
      const [identity] = await h
        .db(TableName.Identity)
        .insert({ name: `identity-${randomId()}`, orgId })
        .returning("id");
      return identity.id;
    }
  });

  describeGroupMemberStoreContract("postgres", postgresFixture);
});
