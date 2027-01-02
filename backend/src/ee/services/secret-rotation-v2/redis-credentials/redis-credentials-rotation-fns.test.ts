import { beforeEach, describe, expect, it, vi } from "vitest";

import { redisCredentialsRotationFactory } from "./redis-credentials-rotation-fns";
import { TRedisCredentialsRotationWithConnection } from "./redis-credentials-rotation-types";

const { redisOptions, authMock, pingMock, callMock, quitMock, verifyHostMock } = vi.hoisted(() => ({
  redisOptions: [] as Record<string, unknown>[],
  authMock: vi.fn(),
  pingMock: vi.fn(),
  callMock: vi.fn(),
  quitMock: vi.fn(),
  verifyHostMock: vi.fn()
}));

vi.mock("ioredis", () => ({
  default: class MockRedis {
    constructor(opts: Record<string, unknown>) {
      redisOptions.push(opts);
    }

    auth = authMock;

    ping = pingMock;

    call = callMock;

    quit = quitMock;
  }
}));

vi.mock("@app/lib/validator/validate-host", () => ({
  verifyHostInputValidity: verifyHostMock
}));

vi.mock("../shared/utils", () => ({
  DEFAULT_PASSWORD_REQUIREMENTS: {
    length: 32,
    required: { digits: 5, lowercase: 5, uppercase: 5, symbols: 0 }
  },
  generatePassword: () => "generated-redis-credential"
}));

const makeRotation = (host: string, sslEnabled = true) =>
  ({
    connection: {
      credentials: {
        host,
        port: 6380,
        username: "admin",
        password: "admin-password",
        sslEnabled,
        sslRejectUnauthorized: true,
        sslCertificate: "-----BEGIN CERTIFICATE-----\nCA\n-----END CERTIFICATE-----"
      }
    },
    parameters: {
      permissionScope: "+@read ~*"
    },
    secretsMapping: {
      username: "REDIS_USER",
      password: "REDIS_PASSWORD"
    }
  }) as unknown as TRedisCredentialsRotationWithConnection;

const createFactory = (host: string, sslEnabled = true) =>
  redisCredentialsRotationFactory(
    makeRotation(host, sslEnabled),
    undefined as never,
    undefined as never,
    undefined as never,
    undefined as never,
    undefined as never
  );

describe("redisCredentialsRotationFactory TLS SNI servername", () => {
  beforeEach(() => {
    redisOptions.length = 0;
    authMock.mockReset().mockResolvedValue("OK");
    pingMock.mockReset().mockResolvedValue("PONG");
    callMock.mockReset().mockResolvedValue("OK");
    quitMock.mockReset().mockResolvedValue("OK");
    verifyHostMock.mockReset().mockResolvedValue(["203.0.113.42"]);
  });

  it("passes original DNS hostname as TLS servername in issueCredentials and checkActiveCredentials", async () => {
    const factory = createFactory("redis-prod.example.com");

    let issued: { username: string; password: string } | undefined;
    await factory.issueCredentials((creds) => {
      issued = creds;
      return Promise.resolve({} as never);
    });
    expect(issued).toBeDefined();
    expect(factory.checkActiveCredentials).toBeDefined();
    if (issued && factory.checkActiveCredentials) {
      await factory.checkActiveCredentials(issued);
    }

    expect(redisOptions).toHaveLength(2);
    for (const opts of redisOptions) {
      expect(opts).toMatchObject({
        host: "203.0.113.42",
        port: 6380,
        tls: {
          rejectUnauthorized: true,
          ca: "-----BEGIN CERTIFICATE-----\nCA\n-----END CERTIFICATE-----",
          servername: "redis-prod.example.com"
        }
      });
    }
  });

  it("omits SNI servername and uses checkServerIdentity for IP literal hosts (RFC 6066)", async () => {
    verifyHostMock.mockResolvedValue(["198.51.100.10"]);
    const factory = createFactory("198.51.100.10");

    expect(factory.checkActiveCredentials).toBeDefined();
    await factory.checkActiveCredentials?.({ username: "u", password: "p" });

    expect(redisOptions).toHaveLength(1);
    const tlsOpts = redisOptions[0].tls as Record<string, unknown>;
    expect(tlsOpts).toHaveProperty("servername", undefined);
    expect(tlsOpts.checkServerIdentity).toBeTypeOf("function");
  });

  it("omits tls options when sslEnabled is false", async () => {
    const factory = createFactory("redis-prod.example.com", false);

    expect(factory.checkActiveCredentials).toBeDefined();
    await factory.checkActiveCredentials?.({ username: "u", password: "p" });

    expect(redisOptions).toHaveLength(1);
    expect(redisOptions[0].tls).toBeUndefined();
  });
});
