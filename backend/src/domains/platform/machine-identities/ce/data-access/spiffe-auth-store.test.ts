import { describeAuthMethodStoreContract, inMemoryIdentityId } from "../testing/auth-method-store-contract";
import { spiffeAuthFactory } from "../testing/federated-auth-method-factories";
import { InMemorySpiffeAuthStore } from "../testing/in-memory-spiffe-auth-store";
import { describeSpiffeAuthStoreContract } from "../testing/spiffe-auth-store-contract";

describeAuthMethodStoreContract(
  "SpiffeAuthStore contract: in memory",
  async () => ({ store: new InMemorySpiffeAuthStore(), newIdentityId: inMemoryIdentityId }),
  spiffeAuthFactory
);

describeSpiffeAuthStoreContract("SpiffeAuthStore cached bundle contract: in memory", async () => ({
  store: new InMemorySpiffeAuthStore(),
  newIdentityId: inMemoryIdentityId
}));
