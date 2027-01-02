import Fastify, { FastifyInstance } from "fastify";
import { vi } from "vitest";

import { AuthMode } from "@app/lib/auth/actor-types";
import { serializerCompiler, validatorCompiler, ZodTypeProvider } from "@app/server/plugins/fastify-zod";

import { registerCertManagerAccessIdentitiesRouter } from "./identities-router";

const ACTOR = { orgId: "6b0c2a62-8a1f-4a6e-9a43-6c3c5f2c9d10" };
const PROJECT_ID = "c1d1f0de-7a55-4b39-8f5e-2f8f3d0f6a21";

const buildServer = async () => {
  const listMemberships = vi.fn().mockResolvedValue({ docs: [], totalCount: 0 });

  const app = Fastify({ logger: false }).withTypeProvider<ZodTypeProvider>();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.addHook("onRequest", async (req) => {
    Object.assign(req, {
      auth: { authMode: AuthMode.JWT },
      actor: ACTOR,
      internalCertManagerProjectId: PROJECT_ID
    });
  });
  await registerCertManagerAccessIdentitiesRouter(app as never, { listMemberships } as never);
  await app.ready();
  return { app, listMemberships };
};

describe("GET /identities", () => {
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  test.each([
    ["the default page when the request names none", "", { limit: 20, offset: 0 }],
    ["the page the request names", "?limit=50&offset=100", { limit: 50, offset: 100 }]
  ])("should list %s", async (_, query, page) => {
    // Setup
    const server = await buildServer();
    app = server.app;

    // Action
    const res = await app.inject({ method: "GET", url: `/identities${query}` });

    // Assert
    expect(res.statusCode).toBe(200);
    expect(server.listMemberships).toHaveBeenCalledWith({ actor: ACTOR, projectId: PROJECT_ID, ...page });
  });
});
