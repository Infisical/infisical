import ratelimiter from "@fastify/rate-limit";
import Fastify from "fastify";
import { describe, expect, test, vi } from "vitest";

import { RateLimitError } from "@app/lib/errors";
import { DEFAULT_RATE_LIMITS, RateLimitConfiguration } from "@app/server/config/rateLimiter";

import { injectRateLimits } from "./inject-rate-limits";

type TRequestOptions = {
  planRateLimits?: Record<string, number>;
  planSlug?: string | null;
  orgId?: string;
};

const injectedFor = async ({ planRateLimits, planSlug = null, orgId = "org-1" }: TRequestOptions) => {
  const app = Fastify({ logger: false });
  const getPlan = vi.fn().mockResolvedValue({ rateLimits: planRateLimits, slug: planSlug });
  app.decorate("services", { licenseService: { getPlan } } as never);
  app.addHook("onRequest", async (req) => {
    Object.assign(req, { auth: orgId ? { orgId, rootOrgId: orgId } : undefined });
  });
  await app.register(injectRateLimits);
  app.get("/", async (req) => ({ rateLimits: req.rateLimits, planSlug: req.rateLimitPlanSlug }));

  const res = await app.inject({ method: "GET", url: "/" });
  await app.close();
  return res.json<{ rateLimits: RateLimitConfiguration; planSlug: string | null }>();
};

const rateLimitsFor = async (options: TRequestOptions) => (await injectedFor(options)).rateLimits;

describe("injectRateLimits", () => {
  test("uses the limits the organization's plan sets", async () => {
    const limits = await rateLimitsFor({ planRateLimits: { readLimit: 900, writeLimit: 800, secretsLimit: 300 } });
    expect(limits).toMatchObject({ readLimit: 900, writeLimit: 800, secretsLimit: 300 });
  });

  test("carries the organization's org limit, and none when the plan sets none", async () => {
    expect((await rateLimitsFor({ planRateLimits: { orgLimit: 2000 } })).orgLimit).toBe(2000);
    expect((await rateLimitsFor({ planRateLimits: {} })).orgLimit).toBeNull();
  });

  test("uses the default limits for a plan that sets none and for a request without an organization", async () => {
    expect(await rateLimitsFor({ planRateLimits: {} })).toEqual(DEFAULT_RATE_LIMITS);
    expect(await rateLimitsFor({ orgId: "" })).toEqual(DEFAULT_RATE_LIMITS);
  });
});

describe("injectRateLimits plan slug", () => {
  test("carries the slug of the organization's plan", async () => {
    expect((await injectedFor({ planRateLimits: {}, planSlug: "pro" })).planSlug).toBe("pro");
  });

  test("is null for a plan without a slug and for a request without an organization", async () => {
    expect((await injectedFor({ planRateLimits: {} })).planSlug).toBeNull();
    expect((await injectedFor({ orgId: "", planSlug: "pro" })).planSlug).toBeNull();
  });
});

describe("injectRateLimits org limit", () => {
  type TCaller = { actorId?: string; rootOrgId?: string; isPublicRoute?: boolean };

  const buildServer = async (orgLimit: number | null) => {
    const app = Fastify({ logger: false });
    app.setErrorHandler((error, _req, reply) => {
      if (error instanceof RateLimitError) return reply.status(429).send({ message: error.message });
      return reply.status(500).send({ message: String(error) });
    });
    await app.register(ratelimiter, { global: false });
    const getPlan = vi.fn().mockResolvedValue({ rateLimits: { orgLimit }, slug: null });
    app.decorate("services", { licenseService: { getPlan } } as never);
    app.addHook("onRequest", async (req) => {
      const caller = JSON.parse(req.headers["x-caller"] as string) as TCaller;
      const rootOrgId = caller.rootOrgId ?? "org-a";
      Object.assign(req, {
        auth: caller.actorId ? { orgId: rootOrgId, rootOrgId } : undefined,
        actor: caller.actorId ? { id: caller.actorId, rootOrgId } : undefined,
        isAuthVerified: Boolean(caller.actorId) && !caller.isPublicRoute
      });
    });
    await app.register(injectRateLimits);
    app.get("/", async () => ({ ok: true }));
    app.get("/switch", { config: { skipOrgBlocklistCheck: true } }, async () => ({ ok: true }));
    await app.ready();
    return app;
  };

  const statusesOf = async (app: Awaited<ReturnType<typeof buildServer>>, callers: TCaller[]) => {
    const statuses: number[] = [];
    for (const caller of callers) {
      // eslint-disable-next-line no-await-in-loop
      const res = await app.inject({ method: "GET", url: "/", headers: { "x-caller": JSON.stringify(caller) } });
      statuses.push(res.statusCode);
    }
    return statuses;
  };

  test("every actor in an organization shares its ceiling", async () => {
    const app = await buildServer(3);
    const callers = [{ actorId: "a" }, { actorId: "b" }, { actorId: "c" }, { actorId: "d" }];
    expect(await statusesOf(app, callers)).toEqual([200, 200, 200, 429]);
    const res = await app.inject({
      method: "GET",
      url: "/",
      headers: { "x-caller": JSON.stringify({ actorId: "d" }) }
    });
    expect(Number(res.headers["retry-after"])).toBeGreaterThan(0);
    expect(await statusesOf(app, [{ actorId: "a", rootOrgId: "org-b" }])).toEqual([200]);
    await app.close();
  });

  test("ignores a plan with no org limit", async () => {
    const app = await buildServer(null);
    const statuses = await statusesOf(
      app,
      Array.from({ length: 5 }, () => ({ actorId: "a" }))
    );
    expect(statuses.every((s) => s === 200)).toBe(true);
    await app.close();
  });

  test("does not count a public route, even when the request carries a token", async () => {
    const app = await buildServer(1);
    const callers = Array.from({ length: 3 }, () => ({ actorId: "a", isPublicRoute: true }));
    expect(await statusesOf(app, callers)).toEqual([200, 200, 200]);
    await app.close();
  });

  test("keeps the org switch routes reachable once the ceiling is spent", async () => {
    const app = await buildServer(1);
    expect(await statusesOf(app, [{ actorId: "a" }, { actorId: "a" }])).toEqual([200, 429]);
    const res = await app.inject({
      method: "GET",
      url: "/switch",
      headers: { "x-caller": JSON.stringify({ actorId: "a" }) }
    });
    expect(res.statusCode).toBe(200);
    await app.close();
  });

  test("does not count a request without an actor", async () => {
    const app = await buildServer(1);
    expect(await statusesOf(app, [{}, {}, {}])).toEqual([200, 200, 200]);
    await app.close();
  });
});
