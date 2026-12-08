import { randomUUID } from "node:crypto";

import { InMemoryProjectPrivilegeLookupStore } from "./in-memory-project-privilege-lookup-store";
import { projectPrivilegeLookupStoreContract } from "./project-privilege-lookup-store-contract";

projectPrivilegeLookupStoreContract("InMemoryProjectPrivilegeLookupStore", async () => {
  const store = new InMemoryProjectPrivilegeLookupStore();
  return {
    store,
    newOrg: async () => randomUUID(),
    addUser: async (user) => {
      const id = randomUUID();
      store.addUser(id, user);
      return id;
    },
    addIdentity: async ({ name }) => {
      const id = randomUUID();
      store.addIdentity(id, { name });
      return id;
    }
  };
});
