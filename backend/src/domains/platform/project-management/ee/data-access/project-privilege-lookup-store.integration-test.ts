import { TableName } from "@app/db/schemas";
import { poolStoreConnection } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";

import { projectPrivilegeLookupStoreContract } from "../testing/project-privilege-lookup-store-contract";
import { ProjectPrivilegeLookupStore } from "./project-privilege-lookup-store";

describe("ProjectPrivilegeLookupStore on Postgres", () => {
  const h = setupIntegration();

  projectPrivilegeLookupStoreContract("ProjectPrivilegeLookupStore", async () => ({
    store: new ProjectPrivilegeLookupStore(poolStoreConnection(h.db, () => h.db)),
    newOrg: async () => (await h.factories.organization()).id,
    addProject: async ({ orgId, name, slug, allowsAdditionalPrivileges }) =>
      (
        await h.factories.project({
          orgId,
          name,
          slug,
          isLegacyAdditionalPrivilegesEnabled: allowsAdditionalPrivileges
        })
      ).project.id,
    scheduleDeletion: async (projectId) => {
      await h
        .db(TableName.Project)
        .where({ id: projectId })
        .update({ deleteAfter: new Date(Date.now() + 86_400_000) });
    },
    addUser: async ({ username, email, superAdmin, firstName, lastName }) =>
      (await h.factories.user({ username, email, superAdmin, firstName, lastName })).id,
    addIdentity: async ({ orgId, name }) => {
      const [identity] = await h.db(TableName.Identity).insert({ orgId, name }).returning("id");
      return identity.id as string;
    }
  }));
});
