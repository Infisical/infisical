import { TableName } from "@app/db/schemas";
import { poolStoreConnection } from "@app/domains/lib/data-access";
import { randomId, setupIntegration } from "@app/domains/lib/testing/integration";

import { KnexGrantSeeder } from "../testing/knex-grant-seeder";
import { describeMembershipStoreContract, TMembershipStoreFixture } from "../testing/membership-store-contract";
import { MembershipQueryStore } from "./membership-query-store";
import { MembershipStore } from "./membership-store";
import { PrivilegeWriteStore } from "./privilege-write-store";

describe("Membership stores on Postgres", () => {
  const h = setupIntegration();

  const postgresFixture = async (): Promise<TMembershipStoreFixture> => {
    const connection = poolStoreConnection(h.db, () => h.db);
    return {
      membershipStore: new MembershipStore(connection),
      membershipQueryStore: new MembershipQueryStore(connection),
      privilegeWriteStore: new PrivilegeWriteStore(connection),
      seed: new KnexGrantSeeder(h.db),
      newOrg: async () => (await h.factories.organization()).id,
      newProject: async (orgId) => (await h.factories.project({ orgId, environments: [] })).project.id,
      newUser: async () => (await h.factories.user()).id,
      newIdentity: async (orgId) => {
        const [identity] = await h
          .db(TableName.Identity)
          .insert({ name: `identity-${randomId()}`, orgId })
          .returning("id");
        return identity.id;
      }
    };
  };

  describeMembershipStoreContract("postgres", postgresFixture);
});
