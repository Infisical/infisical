import { randomUUID } from "node:crypto";

import { InMemoryProjectTemplateMemberLookupStore } from "./in-memory-project-template-member-lookup-store";
import { projectTemplateMemberLookupStoreContract } from "./project-template-member-lookup-store-contract";

projectTemplateMemberLookupStoreContract("InMemoryProjectTemplateMemberLookupStore", async () => {
  const store = new InMemoryProjectTemplateMemberLookupStore();
  return {
    store,
    newOrg: async () => randomUUID(),
    addOrgUser: async (orgId, username) => {
      const userId = randomUUID();
      store.addOrgUser(orgId, { userId, username });
      return userId;
    },
    addOrgGroup: async (orgId, slug) => {
      const groupId = randomUUID();
      store.addOrgGroup(orgId, { groupId, slug });
      return groupId;
    },
    addOrgIdentity: async (orgId, name) => {
      const identityId = randomUUID();
      store.addOrgIdentity(orgId, { identityId, name });
      return identityId;
    }
  };
});
