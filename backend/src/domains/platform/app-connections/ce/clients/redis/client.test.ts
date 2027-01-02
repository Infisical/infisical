import { beforeEach, describe, expect, it, vi } from "vitest";

import { RedisClient } from "./client";

const { redisOptions, authMock, quitMock, verifyHostMock } = vi.hoisted(() => ({
  redisOptions: [] as Record<string, unknown>[],
  authMock: vi.fn(),
  quitMock: vi.fn(),
  verifyHostMock: vi.fn()
}));

vi.mock("ioredis", () => ({
  default: class MockRedis {
    constructor(opts: Record<string, unknown>) {
      redisOptions.push(opts);
    }

    auth = authMock;

    quit = quitMock;
  }
}));

vi.mock("@app/lib/validator/validate-host", () => ({
  verifyHostInputValidity: verifyHostMock
}));

describe("RedisClient.validateCredentials", () => {
  beforeEach(() => {
    redisOptions.length = 0;
    authMock.mockReset().mockResolvedValue("OK");
    quitMock.mockReset().mockResolvedValue("OK");
    verifyHostMock.mockReset().mockResolvedValue(["203.0.113.42"]);
  });

  it("passes original DNS hostname as TLS servername when dialing resolved host IP", async () => {
    const client = new RedisClient({
      credentials: {
        host: "redis.example.com",
        port: 6380,
        username: "default",
        password: "secret",
        sslEnabled: true,
        sslRejectUnauthorized: true,
        sslCertificate: "-----BEGIN CERTIFICATE-----\nFAKE\n-----END CERTIFICATE-----"
      }
    });

    await client.validateCredentials();

    expect(redisOptions).toHaveLength(1);
    expect(redisOptions[0]).toMatchObject({
      host: "203.0.113.42",
      port: 6380,
      tls: {
        rejectUnauthorized: true,
        ca: "-----BEGIN CERTIFICATE-----\nFAKE\n-----END CERTIFICATE-----",
        servername: "redis.example.com"
      }
    });
  });

  it("omits SNI servername and uses checkServerIdentity for IP literal hosts (RFC 6066)", async () => {
    verifyHostMock.mockResolvedValue(["198.51.100.10"]);

    const client = new RedisClient({
      credentials: {
        host: "198.51.100.10",
        port: 6380,
        username: "default",
        password: "secret",
        sslEnabled: true,
        sslRejectUnauthorized: true
      }
    });

    await client.validateCredentials();

    expect(redisOptions).toHaveLength(1);
    const tlsOpts = redisOptions[0].tls as Record<string, unknown>;
    expect(tlsOpts).toHaveProperty("servername", undefined);
    expect(tlsOpts.checkServerIdentity).toBeTypeOf("function");
  });

  it("does not attach tls options when sslEnabled is false", async () => {
    const client = new RedisClient({
      credentials: {
        host: "redis.example.com",
        port: 6379,
        username: "default",
        password: "secret",
        sslEnabled: false,
        sslRejectUnauthorized: true
      }
    });

    await client.validateCredentials();

    expect(redisOptions).toHaveLength(1);
    expect(redisOptions[0].tls).toBeUndefined();
  });
});
