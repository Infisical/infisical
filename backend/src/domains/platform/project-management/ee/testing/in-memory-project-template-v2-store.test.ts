import { randomUUID } from "node:crypto";

import { InMemoryProjectTemplateLinkStore } from "./in-memory-project-template-link-store";
import { InMemoryProjectTemplateV2Store } from "./in-memory-project-template-v2-store";
import { projectTemplateV2StoreContract } from "./project-template-v2-store-contract";

projectTemplateV2StoreContract("InMemoryProjectTemplateV2Store", async () => {
  const linkStore = new InMemoryProjectTemplateLinkStore();
  return {
    store: new InMemoryProjectTemplateV2Store(linkStore),
    linkStore,
    newOrg: async () => randomUUID(),
    newProject: async () => randomUUID()
  };
});
