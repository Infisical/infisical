import { setupRedis } from "@app/domains/lib/testing/integration";

import { describeGatewayLoadCacheContract } from "../testing/gateway-load-cache-contract";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }
}));

describe("GatewayLoadCache on Redis", () => {
  const redis = setupRedis();

  describeGatewayLoadCacheContract("over the Redis key store", () => redis.newKeyStore());
});
