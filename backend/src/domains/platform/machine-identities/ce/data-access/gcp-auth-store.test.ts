import { GcpAuth, TGcpAuthRecord } from "../models/gcp-auth";
import { describeAuthMethodStoreContract, inMemoryIdentityId } from "../testing/auth-method-store-contract";
import { gcpAuthFactory } from "../testing/cloud-auth-method-factories";
import { InMemoryAuthMethodStore } from "../testing/in-memory-auth-method-store";

describeAuthMethodStoreContract(
  "GcpAuthStore contract: in memory",
  async () => ({
    store: new InMemoryAuthMethodStore((record: TGcpAuthRecord) => GcpAuth.restore(record)),
    newIdentityId: inMemoryIdentityId
  }),
  gcpAuthFactory
);
