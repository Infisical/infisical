import { randomUUID } from "node:crypto";

import { describeClientSecretStoreContract } from "../testing/client-secret-store-contract";
import { InMemoryClientSecretStore } from "../testing/in-memory-client-secret-store";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

describeClientSecretStoreContract("in memory", async () => {
  const clientSecretStore = new InMemoryClientSecretStore();
  return {
    clientSecretStore,
    newUniversalAuthId: async () => randomUUID(),
    backdate: async (clientSecretId, createdAt) => clientSecretStore.setCreatedAt(clientSecretId, createdAt)
  };
});
