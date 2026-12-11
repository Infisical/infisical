import { beforeEach, describe, expect, it, vi } from "vitest";

import { AppConnection } from "@app/services/app-connection/app-connection-enums";

import { RedisConnectionMethod } from "./redis-connection-enums";
import { validateRedisConnectionCredentials } from "./redis-connection-fns";
import { TRedisConnectionConfig } from "./redis-connection-types";

const state = vi.hoisted(() => ({
  clientOptions: [] as Record<string, unknown>[],
  hostChecks: [] as string[],
  resolvedHost: "203.0.113.10"
}));

vi.mock("ioredis", () => ({
  default: class {
    auth = vi.fn().mockResolvedValue("OK");
    quit = vi.fn().mockResolvedValue("OK");
    constructor(options: Record<string, unknown>) {
      state.clientOptions.push(options);
    }
  }
}));

vi.mock("@app/ee/services/dynamic-secret/dynamic-secret-fns", () => ({
  verifyHostInputValidity: async ({ host }: { host: string }) => {
    state.hostChecks.push(host);
    return [state.resolvedHost];
  }
}));

const config = (credentials: Record<string, unknown> = {}) =>
  ({
    app: AppConnection.Redis,
    method: RedisConnectionMethod.UsernameAndPassword,
    orgId: "f8b1e5f3-5c1b-4d5f-9e2a-1c3d5e7f9a0b",
    credentials: {
      host: "redis.example.com",
      port: 6380,
      username: "default",
      password: "secret",
      sslEnabled: true,
      sslRejectUnauthorized: true,
      sslCertificate: "-----BEGIN CERTIFICATE-----",
      ...credentials
    }
  }) as TRedisConnectionConfig;

describe("validateRedisConnectionCredentials TLS options", () => {
  beforeEach(() => {
    state.clientOptions.length = 0;
    state.hostChecks.length = 0;
  });

  it("verifies a hostname host against that hostname, not the address it dialed", async () => {
    await validateRedisConnectionCredentials(config());

    expect(state.hostChecks).toEqual(["redis.example.com"]);
    expect(state.clientOptions[0]).toMatchObject({
      host: state.resolvedHost,
      tls: { rejectUnauthorized: true, servername: "redis.example.com" }
    });
    expect(state.clientOptions[0].tls).not.toHaveProperty("checkServerIdentity");
  });

  it("keeps verifying a host configured as an IP against that IP", async () => {
    await validateRedisConnectionCredentials(config({ host: "203.0.113.10" }));

    const { tls } = state.clientOptions[0] as { tls: Record<string, unknown> };
    expect(tls).toHaveProperty("servername", undefined);
    expect(tls.checkServerIdentity).toBeTypeOf("function");
  });

  it("leaves TLS off the client when SSL is disabled", async () => {
    await validateRedisConnectionCredentials(config({ sslEnabled: false }));

    expect(state.clientOptions[0]).not.toHaveProperty("tls");
  });
});
