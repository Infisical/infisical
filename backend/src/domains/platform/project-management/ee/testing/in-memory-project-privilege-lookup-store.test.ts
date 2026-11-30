import { randomUUID } from "node:crypto";

import { InMemoryProjectPrivilegeLookupStore } from "./in-memory-project-privilege-lookup-store";
import { projectPrivilegeLookupStoreContract } from "./project-privilege-lookup-store-contract";

projectPrivilegeLookupStoreContract("InMemoryProjectPrivilegeLookupStore", async () => {
  const store = new InMemoryProjectPrivilegeLookupStore();
  return {
    store,
    newOrg: async () => randomUUID(),
    addProject: async (project) => {
      const id = randomUUID();
      store.addProject({ id, ...project });
      return id;
    },
    scheduleDeletion: async (projectId) => store.scheduleDeletion(projectId),
    addUser: async ({ username, email, superAdmin, firstName, lastName }) => {
      const id = randomUUID();
      store.addUser(id, { username, email, superAdmin, firstName, lastName });
      return id;
    },
    addIdentity: async ({ name }) => {
      const id = randomUUID();
      store.addIdentity(id, { name });
      return id;
    }
  };
});
