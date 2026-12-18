import { OciAuth, TOciAuthRecord } from "../models/oci-auth";
import { describeAuthMethodStoreContract, inMemoryIdentityId } from "../testing/auth-method-store-contract";
import { ociAuthFactory } from "../testing/cloud-auth-method-factories";
import { InMemoryAuthMethodStore } from "../testing/in-memory-auth-method-store";

describeAuthMethodStoreContract(
  "OciAuthStore contract: in memory",
  async () => ({
    store: new InMemoryAuthMethodStore((record: TOciAuthRecord) => OciAuth.restore(record)),
    newIdentityId: inMemoryIdentityId
  }),
  ociAuthFactory
);
