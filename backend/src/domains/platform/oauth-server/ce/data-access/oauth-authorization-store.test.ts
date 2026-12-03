import {
  describeOauthAuthorizationStoreContract,
  inMemoryOauthAuthorizationStoreFixture
} from "../testing/oauth-authorization-store-contract";

describeOauthAuthorizationStoreContract("in memory", inMemoryOauthAuthorizationStoreFixture);
