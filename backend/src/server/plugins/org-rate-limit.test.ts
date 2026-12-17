import ratelimiter from "@fastify/rate-limit";
import Fastify from "fastify";
import { describe, expect, test, vi } from "vitest";

import { RateLimitError } from "@app/lib/errors";

import { orgRateLimit } from "./org-rate-limit";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}));

type TCaller = { actorId?: string; rootOrgId?: string; orgLimit?: number | null };

const createKeyStore = () => {
  const counters = new Map<string, number>();
  let isFailing = false;
  return {
    startFailing: () => {
      isFailing = true;
    },
    incrementByWithFixedExpiry: vi.fn(async (key: string, value: number) => {
      if (isFailing) throw new Error("key store unavailable");
      const total = (counters.get(key) ?? 0) + value;
      counters.set(key, total);
      return total;
    }),
    ttl: vi.fn(async () => 42)
  };
};

const buildServer = async ({ withRateLimiter = true } = {}) => {
  const app = Fastify({ logger: false });
  const keyStore = createKeyStore();
  app.setErrorHandler((error, _req, reply) => {
    if (error instanceof RateLimitError) return reply.status(429).send({ message: error.message });
    return reply.status(500).send({ message: String(error) });
  });
  if (withRateLimiter) await app.register(ratelimiter, { global: false });
  app.addHook("onRequest", async (req) => {
    const caller = JSON.parse(req.headers["x-caller"] as string) as TCaller;
    Object.assign(req, {
      actor: caller.actorId ? { id: caller.actorId, rootOrgId: caller.rootOrgId ?? "org-a" } : undefined,
      rateLimits: { orgLimit: caller.orgLimit === undefined ? 3 : caller.orgLimit }
    });
  });
  await app.register(orgRateLimit, { keyStore });
  app.get("/", async () => ({ ok: true }));
  await app.ready();
  return { app, keyStore };
};

const send = (app: Awaited<ReturnType<typeof buildServer>>["app"], caller: TCaller) =>
  app.inject({ method: "GET", url: "/", headers: { "x-caller": JSON.stringify(caller) } });

const statusesOf = async (app: Awaited<ReturnType<typeof buildServer>>["app"], callers: TCaller[]) => {
  const statuses: number[] = [];
  for (const caller of callers) {
    // eslint-disable-next-line no-await-in-loop
    statuses.push((await send(app, caller)).statusCode);
  }
  return statuses;
};

describe("org rate limit", () => {
  test("every actor in an organization shares its ceiling, with Retry-After once it is spent", async () => {
    const { app } = await buildServer();
    expect(await statusesOf(app, [{ actorId: "a" }, { actorId: "b" }, { actorId: "c" }])).toEqual([200, 200, 200]);
    const res = await send(app, { actorId: "d" });
    expect(res.statusCode).toBe(429);
    expect(res.headers["retry-after"]).toBe("42");
    expect((await send(app, { actorId: "a", rootOrgId: "org-b" })).statusCode).toBe(200);
    await app.close();
  });

  test("ignores a plan with no org limit", async () => {
    const { app, keyStore } = await buildServer();
    const statuses = await statusesOf(
      app,
      Array.from({ length: 5 }, () => ({ actorId: "a", orgLimit: null }))
    );
    expect(statuses.every((s) => s === 200)).toBe(true);
    expect(keyStore.incrementByWithFixedExpiry).not.toHaveBeenCalled();
    await app.close();
  });

  test("does not count a request without an actor", async () => {
    const { app, keyStore } = await buildServer();
    expect((await send(app, {})).statusCode).toBe(200);
    expect(keyStore.incrementByWithFixedExpiry).not.toHaveBeenCalled();
    await app.close();
  });

  test("lets requests through when the key store fails", async () => {
    const { app, keyStore } = await buildServer();
    keyStore.startFailing();
    const statuses = await statusesOf(
      app,
      Array.from({ length: 5 }, () => ({ actorId: "a" }))
    );
    expect(statuses.every((s) => s === 200)).toBe(true);
    await app.close();
  });

  test("does nothing where rate limiting is off", async () => {
    const { app, keyStore } = await buildServer({ withRateLimiter: false });
    const statuses = await statusesOf(
      app,
      Array.from({ length: 5 }, () => ({ actorId: "a" }))
    );
    expect(statuses.every((s) => s === 200)).toBe(true);
    expect(keyStore.incrementByWithFixedExpiry).not.toHaveBeenCalled();
    await app.close();
  });
});
