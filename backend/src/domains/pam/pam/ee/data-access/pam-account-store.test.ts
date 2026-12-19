import { randomUUID } from "node:crypto";

import { InMemoryPamAccountStore } from "../testing/in-memory-pam-account-store";
import { describePamAccountStoreContract } from "../testing/pam-account-store-contract";

describePamAccountStoreContract("PamAccountStore contract: in memory", async () => {
  const store = new InMemoryPamAccountStore();
  return { store, newFolderId: async () => randomUUID(), addAccount: async (folderId) => store.addAccount(folderId) };
});
