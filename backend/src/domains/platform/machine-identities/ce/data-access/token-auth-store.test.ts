import { TokenAuth, TTokenAuthRecord } from "../models/token-auth";
import { tokenAuthFactory } from "../testing/auth-method-factories";
import { describeAuthMethodStoreContract, inMemoryIdentityId } from "../testing/auth-method-store-contract";
import { InMemoryAuthMethodStore } from "../testing/in-memory-auth-method-store";

describeAuthMethodStoreContract(
  "TokenAuthStore contract: in memory",
  async () => ({
    store: new InMemoryAuthMethodStore((record: TTokenAuthRecord) => TokenAuth.restore(record)),
    newIdentityId: inMemoryIdentityId
  }),
  tokenAuthFactory
);
