import { randomUUID } from "node:crypto";

import { InMemoryProjectTemplateStore } from "./in-memory-project-template-store";
import { projectTemplateStoreContract } from "./project-template-store-contract";

projectTemplateStoreContract("InMemoryProjectTemplateStore", async () => {
  const store = new InMemoryProjectTemplateStore();
  return {
    store,
    newOrg: async () => randomUUID(),
    addOrgUser: async (orgId, username) => {
      const membershipId = randomUUID();
      store.addOrgUser(orgId, { membershipId, username });
      return membershipId;
    },
    addOrgGroup: async (orgId, slug) => {
      const id = randomUUID();
      store.addOrgGroup(orgId, { id, slug });
      return id;
    },
    addOrgIdentity: async (orgId, name) => {
      const id = randomUUID();
      store.addOrgIdentity(orgId, { id, name });
      return id;
    }
  };
});
