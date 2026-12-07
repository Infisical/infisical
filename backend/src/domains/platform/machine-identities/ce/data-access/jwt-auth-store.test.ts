import { JwtAuth, TJwtAuthRecord } from "../models/jwt-auth";
import { describeAuthMethodStoreContract, inMemoryIdentityId } from "../testing/auth-method-store-contract";
import { jwtAuthFactory } from "../testing/federated-auth-method-factories";
import { InMemoryAuthMethodStore } from "../testing/in-memory-auth-method-store";

describeAuthMethodStoreContract(
  "JwtAuthStore contract: in memory",
  async () => ({
    store: new InMemoryAuthMethodStore((record: TJwtAuthRecord) => JwtAuth.restore(record)),
    newIdentityId: inMemoryIdentityId
  }),
  jwtAuthFactory
);
