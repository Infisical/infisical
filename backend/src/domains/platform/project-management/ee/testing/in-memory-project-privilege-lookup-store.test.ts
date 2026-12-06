import { randomUUID } from "node:crypto";

import { InMemoryProjectPrivilegeLookupStore } from "./in-memory-project-privilege-lookup-store";
import { projectPrivilegeLookupStoreContract } from "./project-privilege-lookup-store-contract";

projectPrivilegeLookupStoreContract("InMemoryProjectPrivilegeLookupStore", async () => {
  const store = new InMemoryProjectPrivilegeLookupStore();
  return {
    store,
    addUser: async (user) => {
      const id = randomUUID();
      store.addUser(id, user);
      return id;
    }
  };
});
