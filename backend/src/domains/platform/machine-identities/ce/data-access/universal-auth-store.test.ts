import { inMemoryIdentityId } from "../testing/auth-method-store-contract";
import { InMemoryUniversalAuthStore } from "../testing/in-memory-universal-auth-store";
import { describeUniversalAuthStoreContract } from "../testing/universal-auth-store-contract";

describeUniversalAuthStoreContract("in memory", async () => ({
  store: new InMemoryUniversalAuthStore(),
  newIdentityId: inMemoryIdentityId
}));
