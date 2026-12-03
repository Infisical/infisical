import {
  describeGatewayPoolStoreContract,
  inMemoryGatewayPoolStoreFixture
} from "../testing/gateway-pool-store-contract";

describeGatewayPoolStoreContract("in memory", inMemoryGatewayPoolStoreFixture);
