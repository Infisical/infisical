import Fastify, { FastifyInstance } from "fastify";
import { vi } from "vitest";

import { OrganizationsSchema, ProjectType } from "@app/db/schemas";
import { AuthMode } from "@app/lib/auth/actor-types";
import { serializerCompiler, validatorCompiler, ZodTypeProvider } from "@app/server/plugins/fastify-zod";

import { registerOrganizationRouter } from "./organization-router";

const ORG_ID = "6b0c2a62-8a1f-4a6e-9a43-6c3c5f2c9d10";
const PAM_PROJECT_ID = "c1d1f0de-7a55-4b39-8f5e-2f8f3d0f6a21";

const buildServer = async (pamProjectId: string | null) => {
  const now = new Date();
  const organization = OrganizationsSchema.parse({
    id: ORG_ID,
    name: "Acme",
    slug: "acme",
    createdAt: now,
    updatedAt: now,
    userTokenExpiration: "90d"
  });
  const getOrganization = vi.fn().mockResolvedValue(organization);
  const findNewestProjectId = vi.fn().mockResolvedValue(pamProjectId);

  const app = Fastify({ logger: false }).withTypeProvider<ZodTypeProvider>();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.addHook("onRequest", async (req) => {
    Object.assign(req, { auth: { authMode: AuthMode.JWT }, actor: { orgId: ORG_ID } });
  });
  await app.register(registerOrganizationRouter as never, {
    organizationsService: { getOrganization },
    projectsService: { findNewestProjectId }
  });
  await app.ready();
  return { app, findNewestProjectId };
};

describe("GET /:organizationId", () => {
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  test("should return the org with the newest PAM project Projects reports for it", async () => {
    // Setup
    const server = await buildServer(PAM_PROJECT_ID);
    app = server.app;

    // Action
    const res = await app.inject({ method: "GET", url: `/${ORG_ID}` });

    // Assert
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ organization: { id: ORG_ID, slug: "acme", pamProjectId: PAM_PROJECT_ID } });
    expect(server.findNewestProjectId).toHaveBeenCalledWith({ orgId: ORG_ID, type: ProjectType.PAM });
  });

  test("should return a null PAM project for an org without one", async () => {
    // Setup
    const server = await buildServer(null);
    app = server.app;

    // Action
    const res = await app.inject({ method: "GET", url: `/${ORG_ID}` });

    // Assert
    expect(res.statusCode).toBe(200);
    expect((res.json() as { organization: { pamProjectId: string | null } }).organization.pamProjectId).toBeNull();
  });
});
