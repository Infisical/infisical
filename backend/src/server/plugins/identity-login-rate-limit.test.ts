import ratelimiter from "@fastify/rate-limit";
import Fastify, { FastifyInstance } from "fastify";
import { describe, expect, test, vi } from "vitest";

import { RateLimitError } from "@app/lib/errors";
import { DEFAULT_RATE_LIMITS, identityLoginLimit } from "@app/server/config/rateLimiter";

import { identityLoginRateLimit } from "./identity-login-rate-limit";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}));

const ORG_A_IDENTITY = "8f6c2f4e-58a5-4b1c-9d6a-0b7f4b6c1a01";
const ORG_B_IDENTITY = "8f6c2f4e-58a5-4b1c-9d6a-0b7f4b6c1a02";
const UNKNOWN_IDENTITY = "8f6c2f4e-58a5-4b1c-9d6a-0b7f4b6c1a03";
const ORG_A_SUB_IDENTITY = "8f6c2f4e-58a5-4b1c-9d6a-0b7f4b6c1a04";
const MALFORMED_IDENTITY_ID = "identity-123";

const createKeyStore = () => {
  const items = new Map<string, string>();
  const counters = new Map<string, number>();
  let isFailing = false;
  const assertUp = () => {
    if (isFailing) throw new Error("key store unavailable");
  };

  return {
    startFailing: () => {
      isFailing = true;
    },
    getItem: vi.fn(async (key: string) => {
      assertUp();
      return items.get(key) ?? null;
    }),
    setItemWithExpiry: vi.fn(async (key: string, _expiry: number | string, value: string | number | Buffer) => {
      assertUp();
      items.set(key, String(value));
      return "OK" as const;
    }),
    incrementByWithFixedExpiry: vi.fn(async (key: string, value: number) => {
      assertUp();
      const total = (counters.get(key) ?? 0) + value;
      counters.set(key, total);
      return total;
    }),
    ttl: vi.fn(async () => 42)
  };
};

const buildServer = async ({
  withRateLimiter = true,
  writeLimits = { "org-a": 300, "org-b": 300 } as Record<string, number | undefined>
} = {}) => {
  const app = Fastify({ logger: false });
  const keyStore = createKeyStore();
  const orgByIdentity: Record<string, string> = {
    [ORG_A_IDENTITY]: "org-a",
    [ORG_B_IDENTITY]: "org-b",
    [ORG_A_SUB_IDENTITY]: "org-a-sub"
  };
  const rootByOrg: Record<string, string> = { "org-a-sub": "org-a" };
  const organizationsService = {
    resolveRootOrgId: vi.fn(async (orgId: string) => rootByOrg[orgId] ?? orgId)
  };
  const identityService = {
    findById: vi.fn(async (id: string) => (orgByIdentity[id] ? { id, orgId: orgByIdentity[id] } : undefined))
  };
  const licenseService = {
    getPlan: vi.fn(async (orgId: string) => ({ rateLimits: { writeLimit: writeLimits[orgId] } }))
  };

  app.setErrorHandler((error, _req, reply) => {
    if (error instanceof RateLimitError) return reply.status(429).send({ message: error.message });
    return reply.status(500).send({ message: String(error) });
  });

  if (withRateLimiter) {
    await app.register(ratelimiter, {
      timeWindow: 60 * 1000,
      max: 600,
      keyGenerator: (req) => req.realIp,
      errorResponseBuilder: () => {
        throw new RateLimitError({ message: "Rate limit exceeded" });
      }
    });
  }

  app.addHook("onRequest", async (req) => {
    Object.assign(req, { realIp: (req.headers["x-ip"] as string | undefined) ?? "10.0.0.1" });
  });

  await app.register(identityLoginRateLimit, {
    keyStore,
    identityService: identityService as never,
    licenseService: licenseService as never,
    organizationsService
  });

  app.post(
    "/aws-auth/login",
    {
      config: { rateLimit: identityLoginLimit },
      preHandler: (req, reply) =>
        app.identityLoginRateLimit(req, reply, (req.body as { identityId: string }).identityId)
    },
    async () => ({ ok: true })
  );

  await app.ready();
  return { app, keyStore, identityService, licenseService };
};

const login = (app: FastifyInstance, identityId: string, ip = "10.0.0.1") =>
  app.inject({ method: "POST", url: "/aws-auth/login", headers: { "x-ip": ip }, payload: { identityId } });

const statusesOf = async (count: number, send: () => ReturnType<typeof login>) => {
  const statuses: number[] = [];
  for (let i = 0; i < count; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    statuses.push((await send()).statusCode);
  }
  return statuses;
};

const countOf = (statuses: number[], status: number) => statuses.filter((s) => s === status).length;

describe("identity login rate limit", () => {
  test("gives a login its organization's write limit, with Retry-After once it is spent", async () => {
    const { app } = await buildServer();

    const statuses = await statusesOf(300, () => login(app, ORG_A_IDENTITY));
    const refused = await login(app, ORG_A_IDENTITY);

    expect(countOf(statuses, 200)).toBe(300);
    expect(refused.statusCode).toBe(429);
    expect(refused.headers["retry-after"]).toBe("42");
    expect(refused.json<{ message: string }>().message).toBe("Rate limit exceeded. Please try again in 42 seconds");
  });

  test("uses the default write limit for a plan that sets none", async () => {
    const { app } = await buildServer({ writeLimits: {} });

    const statuses = await statusesOf(DEFAULT_RATE_LIMITS.writeLimit + 1, () => login(app, ORG_A_IDENTITY));

    expect(countOf(statuses, 200)).toBe(DEFAULT_RATE_LIMITS.writeLimit);
    expect(statuses.at(-1)).toBe(429);
  });

  test("counts each organization separately behind the same address", async () => {
    const { app } = await buildServer();

    await statusesOf(300, () => login(app, ORG_A_IDENTITY));

    expect((await login(app, ORG_A_IDENTITY)).statusCode).toBe(429);
    expect((await login(app, ORG_B_IDENTITY)).statusCode).toBe(200);
  });

  test("counts a sub-organization's logins with its root organization's", async () => {
    const { app, licenseService } = await buildServer();

    const statuses = await statusesOf(300, () => login(app, ORG_A_IDENTITY));

    expect(countOf(statuses, 200)).toBe(300);
    expect((await login(app, ORG_A_SUB_IDENTITY)).statusCode).toBe(429);
    expect(licenseService.getPlan).not.toHaveBeenCalledWith("org-a-sub");
  });

  test("counts each address separately for one organization", async () => {
    const { app } = await buildServer();

    await statusesOf(300, () => login(app, ORG_A_IDENTITY));

    expect((await login(app, ORG_A_IDENTITY)).statusCode).toBe(429);
    expect((await login(app, ORG_A_IDENTITY, "10.0.0.2")).statusCode).toBe(200);
  });

  test("gives an unknown identity the default limit and looks it up once", async () => {
    const { app, identityService, licenseService } = await buildServer();

    const statuses = await statusesOf(DEFAULT_RATE_LIMITS.writeLimit + 1, () => login(app, UNKNOWN_IDENTITY));

    expect(countOf(statuses, 200)).toBe(DEFAULT_RATE_LIMITS.writeLimit);
    expect(statuses.at(-1)).toBe(429);
    expect(identityService.findById).toHaveBeenCalledTimes(1);
    expect(licenseService.getPlan).not.toHaveBeenCalled();
  });

  test("never queries the database for an id that is not a UUID", async () => {
    const { app, identityService, keyStore } = await buildServer();

    expect((await login(app, MALFORMED_IDENTITY_ID)).statusCode).toBe(200);
    expect(identityService.findById).not.toHaveBeenCalled();
    expect(keyStore.getItem).not.toHaveBeenCalled();
  });

  test("caches the identity's organization", async () => {
    const { app, identityService } = await buildServer();

    await statusesOf(5, () => login(app, ORG_A_IDENTITY));

    expect(identityService.findById).toHaveBeenCalledTimes(1);
  });

  test("refuses at the per-address ceiling before looking anything up", async () => {
    const { app, licenseService } = await buildServer({ writeLimits: { "org-a": 5000 } });

    const statuses = await statusesOf(identityLoginLimit.max as number, () => login(app, ORG_A_IDENTITY));
    const refused = await login(app, ORG_A_IDENTITY);

    expect(countOf(statuses, 200)).toBe(identityLoginLimit.max);
    expect(refused.statusCode).toBe(429);
    expect(licenseService.getPlan).toHaveBeenCalledTimes(identityLoginLimit.max as number);
  });

  test("lets the login through when the key store fails", async () => {
    const { app, keyStore } = await buildServer();
    keyStore.startFailing();

    expect((await login(app, ORG_A_IDENTITY)).statusCode).toBe(200);
  });

  test("does nothing where the rate limiter is not registered", async () => {
    const { app, identityService, keyStore } = await buildServer({ withRateLimiter: false });

    const statuses = await statusesOf(DEFAULT_RATE_LIMITS.writeLimit + 1, () => login(app, UNKNOWN_IDENTITY));

    expect(countOf(statuses, 200)).toBe(DEFAULT_RATE_LIMITS.writeLimit + 1);
    expect(identityService.findById).not.toHaveBeenCalled();
    expect(keyStore.incrementByWithFixedExpiry).not.toHaveBeenCalled();
  });
});
