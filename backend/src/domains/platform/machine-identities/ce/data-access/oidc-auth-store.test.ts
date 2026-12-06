import { OidcAuth, TOidcAuthRecord } from "../models/oidc-auth";
import { describeAuthMethodStoreContract, inMemoryIdentityId } from "../testing/auth-method-store-contract";
import { oidcAuthFactory } from "../testing/federated-auth-method-factories";
import { InMemoryAuthMethodStore } from "../testing/in-memory-auth-method-store";

describeAuthMethodStoreContract(
  "OidcAuthStore contract: in memory",
  async () => ({
    store: new InMemoryAuthMethodStore((record: TOidcAuthRecord) => OidcAuth.restore(record)),
    newIdentityId: inMemoryIdentityId
  }),
  oidcAuthFactory
);
