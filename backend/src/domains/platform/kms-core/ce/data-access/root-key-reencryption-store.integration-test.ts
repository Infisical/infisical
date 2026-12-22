import { setupRedis } from "@app/domains/lib/testing/integration";

import { describeRootKeyReencryptionStoreContract } from "../testing/root-key-reencryption-store-contract";
import { RootKeyReencryptionStore } from "./root-key-reencryption-store";

describe("RootKeyReencryptionStore on Redis", () => {
  const redis = setupRedis();

  describeRootKeyReencryptionStoreContract("Redis key store", async () => {
    const keyStore = await redis.newKeyStore();
    return { store: new RootKeyReencryptionStore(keyStore), keyStore };
  });
});
