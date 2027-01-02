import Fastify, { FastifyInstance } from "fastify";
import { vi } from "vitest";

import { AuthMode } from "@app/lib/auth/actor-types";
import { serializerCompiler, validatorCompiler, ZodTypeProvider } from "@app/server/plugins/fastify-zod";

import { registerOrgGroupMembershipRouter } from "./org-group-membership-router";

const ACTOR = { orgId: "6b0c2a62-8a1f-4a6e-9a43-6c3c5f2c9d10" };

const buildServer = async () => {
  const listGroups = vi.fn().mockResolvedValue({ memberships: [], totalCount: 0 });

  const app = Fastify({ logger: false }).withTypeProvider<ZodTypeProvider>();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.addHook("onRequest", async (req) => {
    Object.assign(req, { auth: { authMode: AuthMode.JWT }, actor: ACTOR });
  });
  await app.register(registerOrgGroupMembershipRouter as never, { orgGroupMembershipService: { listGroups } });
  await app.ready();
  return { app, listGroups };
};

describe("GET /memberships/groups", () => {
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  test.each([
    ["the default page when the request names none", "", { limit: 100, offset: 0 }],
    ["the page the request names", "?limit=25&offset=50", { limit: 25, offset: 50 }]
  ])("should list %s", async (_, query, filter) => {
    // Setup
    const server = await buildServer();
    app = server.app;

    // Action
    const res = await app.inject({ method: "GET", url: `/memberships/groups${query}` });

    // Assert
    expect(res.statusCode).toBe(200);
    expect(server.listGroups).toHaveBeenCalledWith({ actor: ACTOR, filter });
  });
});
