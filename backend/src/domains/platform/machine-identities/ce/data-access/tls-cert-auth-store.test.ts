import { TlsCertAuth, TTlsCertAuthRecord } from "../models/tls-cert-auth";
import { describeAuthMethodStoreContract, inMemoryIdentityId } from "../testing/auth-method-store-contract";
import { InMemoryAuthMethodStore } from "../testing/in-memory-auth-method-store";
import { tlsCertAuthFactory } from "../testing/tls-cert-auth-factory";

describeAuthMethodStoreContract(
  "TlsCertAuthStore contract: in memory",
  async () => ({
    store: new InMemoryAuthMethodStore((record: TTlsCertAuthRecord) => TlsCertAuth.restore(record)),
    newIdentityId: inMemoryIdentityId
  }),
  tlsCertAuthFactory
);
