import {
  describeAccessTokenStoreContract,
  inMemoryAccessTokenStoreFixture
} from "../testing/access-token-store-contract";

describeAccessTokenStoreContract("in memory", inMemoryAccessTokenStoreFixture);
