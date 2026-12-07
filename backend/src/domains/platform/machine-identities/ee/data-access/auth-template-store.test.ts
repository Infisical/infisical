import { randomUUID } from "node:crypto";

import { describeAuthTemplateStoreContract } from "../testing/auth-template-store-contract";
import { buildMachineIdentitiesEeStores } from "../testing/build-machine-identities-ee-stores";

describeAuthTemplateStoreContract("AuthTemplateStore contract: in memory", async () => {
  const { authTemplateStore, linkIdentity } = buildMachineIdentitiesEeStores();
  return { store: authTemplateStore, newOrgId: async () => randomUUID(), linkIdentity };
});
