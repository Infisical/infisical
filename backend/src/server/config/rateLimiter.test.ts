import ratelimiter from "@fastify/rate-limit";
import Fastify from "fastify";
import { describe, expect, test } from "vitest";

import { AuthMode } from "@app/lib/auth/actor-types";
import { RateLimitError } from "@app/lib/errors";
import { DEFAULT_RATE_LIMITS, mfaRateLimit, readLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

type TCaller = {
  ip: string;
  actorId?: string;
  orgId?: string;
  mfaUserId?: string;
  isPublicRoute?: boolean;
  withAuth?: boolean;
};

const buildServer = async () => {
  const app = Fastify({ logger: false });
  app.setErrorHandler((error, _req, reply) => {
    if (error instanceof RateLimitError) return reply.status(429).send({ message: error.message });
    return reply.status(500).send({ message: String(error) });
  });
  await app.register(ratelimiter, {
    global: false,
    errorResponseBuilder: () => {
      throw new RateLimitError({ message: "Rate limit exceeded" });
    }
  });
  app.addHook("onRequest", async (req) => {
    const caller = JSON.parse(req.headers["x-caller"] as string) as TCaller;
    Object.assign(req, {
      realIp: caller.ip,
      isAuthVerified: Boolean(caller.actorId) && !caller.isPublicRoute,
      auth: caller.withAuth ? { authMode: AuthMode.JWT } : undefined,
      rateLimits: DEFAULT_RATE_LIMITS,
      actor: caller.actorId ? { type: "user", id: caller.actorId, orgId: caller.orgId ?? "org-1" } : undefined,
      mfa: caller.mfaUserId ? { userId: caller.mfaUserId } : undefined
    });
  });
  app.get("/read", { config: { rateLimit: readLimit } }, async () => ({ ok: true }));
  app.post("/mfa", { config: { rateLimit: mfaRateLimit } }, async () => ({ ok: true }));
  app.get("/verified-read", { config: { rateLimit: readLimit }, onRequest: verifyAuth([AuthMode.JWT]) }, async () => ({
    ok: true
  }));
  await app.ready();
  return app;
};

const sendMany = async (count: number, send: () => Promise<{ statusCode: number }>) => {
  const statuses: number[] = [];
  for (let i = 0; i < count; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    statuses.push((await send()).statusCode);
  }
  return statuses.filter((s) => s === 429).length;
};

const read = (app: Awaited<ReturnType<typeof buildServer>>, caller: TCaller) =>
  app.inject({ method: "GET", url: "/read", headers: { "x-caller": JSON.stringify(caller) } });

describe("actor-keyed route limits", () => {
  test("callers sharing an IP get separate counts", async () => {
    const app = await buildServer();
    const { readLimit: max } = DEFAULT_RATE_LIMITS;
    expect(await sendMany(max, () => read(app, { ip: "10.0.0.1", actorId: "a" }))).toBe(0);
    expect((await read(app, { ip: "10.0.0.1", actorId: "a" })).statusCode).toBe(429);
    expect((await read(app, { ip: "10.0.0.1", actorId: "b" })).statusCode).toBe(200);
    await app.close();
  });

  test("one caller across IPs shares one count", async () => {
    const app = await buildServer();
    const { readLimit: max } = DEFAULT_RATE_LIMITS;
    let i = 0;
    const limited = await sendMany(max + 1, () => {
      i += 1;
      return read(app, { ip: `10.0.0.${i}`, actorId: "a" });
    });
    expect(limited).toBe(1);
    await app.close();
  });

  test("the same caller in another org gets that org's count", async () => {
    const app = await buildServer();
    const { readLimit: max } = DEFAULT_RATE_LIMITS;
    await sendMany(max + 1, () => read(app, { ip: "10.0.0.1", actorId: "a", orgId: "org-1" }));
    expect((await read(app, { ip: "10.0.0.1", actorId: "a", orgId: "org-2" })).statusCode).toBe(200);
    await app.close();
  });

  test("a request without an actor is counted per IP", async () => {
    const app = await buildServer();
    const { readLimit: max } = DEFAULT_RATE_LIMITS;
    expect(await sendMany(max + 1, () => read(app, { ip: "10.0.0.1" }))).toBe(1);
    expect((await read(app, { ip: "10.0.0.2" })).statusCode).toBe(200);
    await app.close();
  });

  test("a route whose verifyAuth runs in onRequest is counted per caller", async () => {
    const app = await buildServer();
    const { readLimit: max } = DEFAULT_RATE_LIMITS;
    const verifiedRead = (actorId: string) =>
      app.inject({
        method: "GET",
        url: "/verified-read",
        headers: { "x-caller": JSON.stringify({ ip: "10.0.0.1", actorId, isPublicRoute: true, withAuth: true }) }
      });
    expect(await sendMany(max, () => verifiedRead("a"))).toBe(0);
    expect((await verifiedRead("a")).statusCode).toBe(429);
    expect((await verifiedRead("b")).statusCode).toBe(200);
    await app.close();
  });

  test("a public route counts per IP even when the request carries a token", async () => {
    const app = await buildServer();
    const { readLimit: max } = DEFAULT_RATE_LIMITS;
    let i = 0;
    const limited = await sendMany(max + 1, () => {
      i += 1;
      return read(app, { ip: "10.0.0.1", actorId: `a-${i}`, isPublicRoute: true });
    });
    expect(limited).toBe(1);
    await app.close();
  });

  test("MFA attempts are counted per user, so a new MFA token does not reset the count", async () => {
    const app = await buildServer();
    const { mfaRateLimit: max } = DEFAULT_RATE_LIMITS;
    let i = 0;
    const limited = await sendMany(max + 1, () => {
      i += 1;
      return app.inject({
        method: "POST",
        url: "/mfa",
        headers: {
          authorization: `Bearer token-${i}`,
          "x-caller": JSON.stringify({ ip: `10.0.0.${i}`, mfaUserId: "user-1" })
        }
      });
    });
    expect(limited).toBe(1);
    await app.close();
  });
});
