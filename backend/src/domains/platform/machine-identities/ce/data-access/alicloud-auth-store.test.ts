import { AliCloudAuth, TAliCloudAuthRecord } from "../models/alicloud-auth";
import { describeAuthMethodStoreContract, inMemoryIdentityId } from "../testing/auth-method-store-contract";
import { aliCloudAuthFactory } from "../testing/cloud-auth-method-factories";
import { InMemoryAuthMethodStore } from "../testing/in-memory-auth-method-store";

describeAuthMethodStoreContract(
  "AliCloudAuthStore contract: in memory",
  async () => ({
    store: new InMemoryAuthMethodStore((record: TAliCloudAuthRecord) => AliCloudAuth.restore(record)),
    newIdentityId: inMemoryIdentityId
  }),
  aliCloudAuthFactory
);
