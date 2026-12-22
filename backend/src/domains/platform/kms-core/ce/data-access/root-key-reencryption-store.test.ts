import { InMemoryKeyStore } from "@app/domains/lib/key-store/testing/in-memory-key-store";

import { describeRootKeyReencryptionStoreContract } from "../testing/root-key-reencryption-store-contract";
import { RootKeyReencryptionStore } from "./root-key-reencryption-store";

describeRootKeyReencryptionStoreContract("in memory", async () => {
  const keyStore = new InMemoryKeyStore();
  return { store: new RootKeyReencryptionStore(keyStore), keyStore };
});
