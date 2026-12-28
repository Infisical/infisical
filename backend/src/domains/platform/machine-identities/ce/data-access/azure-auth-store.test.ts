import { AzureAuth, TAzureAuthRecord } from "../models/azure-auth";
import { describeAuthMethodStoreContract, inMemoryIdentityId } from "../testing/auth-method-store-contract";
import { azureAuthFactory } from "../testing/cloud-auth-method-factories";
import { InMemoryAuthMethodStore } from "../testing/in-memory-auth-method-store";

describeAuthMethodStoreContract(
  "AzureAuthStore contract: in memory",
  async () => ({
    store: new InMemoryAuthMethodStore((record: TAzureAuthRecord) => AzureAuth.restore(record)),
    newIdentityId: inMemoryIdentityId
  }),
  azureAuthFactory
);
