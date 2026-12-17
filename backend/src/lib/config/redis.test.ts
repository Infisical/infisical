import { EventEmitter } from "node:events";

import type { Redis } from "ioredis";

import { logger } from "@app/lib/logger";

import { attachConnectionLogging, buildRedisFromConfig, createThrottledRedisErrorLogger } from "./redis";

vi.mock("@app/lib/logger", () => ({ logger: { error: vi.fn(), info: vi.fn() } }));

vi.mock("ioredis", async () => {
  const { EventEmitter: Emitter } = await import("node:events");
  function FakeCluster() {}
  class FakeRedis extends Emitter {
    static Cluster = FakeCluster;

    options: unknown;

    constructor(...args: unknown[]) {
      super();
      this.options = args[args.length - 1];
    }
  }
  return { Redis: FakeRedis, Cluster: FakeCluster };
});

const refused = () => Object.assign(new Error("connect ECONNREFUSED 10.0.0.1:6379"), { code: "ECONNREFUSED" });
const loggedLine = (call: number) => vi.mocked(logger.error).mock.calls[call]?.[1] as unknown;

describe("createThrottledRedisErrorLogger", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.mocked(logger.error).mockClear();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test("callers sharing a logger share one limit per error key, and their fields are logged", () => {
    const { log } = createThrottledRedisErrorLogger("queue-workers", "Queue worker error");
    log(refused(), undefined, { queue: "audit-log" });
    log(refused(), undefined, { queue: "secret-sync" });
    log(refused(), undefined, { queue: "audit-log" });
    expect(logger.error).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(10_000);
    log(refused(), undefined, { queue: "secret-sync" });
    expect(logger.error).toHaveBeenCalledTimes(2);
    expect(loggedLine(1)).toBe(
      "Queue worker error [client=queue-workers] [error=ECONNREFUSED] [suppressedCount=2] [queue=secret-sync] [message=connect ECONNREFUSED 10.0.0.1:6379]"
    );
  });

  test("attachConnectionLogging keeps its connection error line", () => {
    const client = new EventEmitter() as unknown as Redis;
    attachConnectionLogging(client, "main");
    client.emit("error", refused());
    expect(loggedLine(0)).toBe(
      "Redis connection error [client=main] [error=ECONNREFUSED] [suppressedCount=0] [message=connect ECONNREFUSED 10.0.0.1:6379]"
    );
  });
});

describe("buildRedisFromConfig in Sentinel mode", () => {
  const sentinelConfig = {
    REDIS_SENTINEL_HOSTS: [{ host: "sentinel-1", port: 26379 }],
    REDIS_SENTINEL_MASTER_NAME: "mymaster"
  };
  const builtOptions = (cfg: Parameters<typeof buildRedisFromConfig>[0]) =>
    (buildRedisFromConfig(cfg) as unknown as { options: Record<string, unknown> }).options;

  test("REDIS_SENTINEL_ENABLE_TLS turns on TLS for both the Sentinel and the Redis node connections", () => {
    const options = builtOptions({ ...sentinelConfig, REDIS_SENTINEL_ENABLE_TLS: true });
    expect(options.enableTLSForSentinelMode).toBe(true);
    expect(options.tls).toEqual({});
    expect(options.sentinelTLS).toEqual({});
  });

  test.each([false, undefined])("REDIS_SENTINEL_ENABLE_TLS=%s leaves both connections in plaintext", (flag) => {
    const options = builtOptions({ ...sentinelConfig, REDIS_SENTINEL_ENABLE_TLS: flag });
    expect(options.tls).toBeUndefined();
    expect(options.sentinelTLS).toBeUndefined();
  });
});
