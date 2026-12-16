import { poolStoreConnection } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";

import { projectPrivilegeLookupStoreContract } from "../testing/project-privilege-lookup-store-contract";
import { ProjectPrivilegeLookupStore } from "./project-privilege-lookup-store";

describe("ProjectPrivilegeLookupStore on Postgres", () => {
  const h = setupIntegration();

  projectPrivilegeLookupStoreContract("ProjectPrivilegeLookupStore", async () => ({
    store: new ProjectPrivilegeLookupStore(poolStoreConnection(h.db, () => h.db)),
    addUser: async ({ username, email, superAdmin, firstName, lastName }) =>
      (await h.factories.user({ username, email, superAdmin, firstName, lastName })).id
  }));
});
