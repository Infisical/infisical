import {
  describeOauthClientStoreContract,
  inMemoryOauthClientStoreFixture
} from "../testing/oauth-client-store-contract";

describeOauthClientStoreContract("in memory", inMemoryOauthClientStoreFixture);
