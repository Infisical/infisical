import { setupRedis } from "@app/domains/lib/testing/integration";

import { describeGatewayLoadCacheContract } from "../testing/gateway-load-cache-contract";

describe("GatewayLoadCache on Redis", () => {
  const redis = setupRedis();

  describeGatewayLoadCacheContract("over the Redis key store", () => redis.newKeyStore());
});
