import Fastify, { FastifyInstance } from "fastify";
import { vi } from "vitest";

import { EntityNotFoundError, RuleViolationError, StateConflictError } from "@app/domains/lib/errors";
import { AuthMode } from "@app/lib/auth/actor-types";
import { ScimRequestError } from "@app/lib/errors";
import { recordScimOperationMetric, ScimOperation } from "@app/lib/telemetry/metrics";
import { fastifyErrHandler } from "@app/server/plugins/error-handler";
import { serializerCompiler, validatorCompiler, ZodTypeProvider } from "@app/server/plugins/fastify-zod";

import { invalidScimFilter, scimDetails } from "../services/helpers/scim-errors";
import { registerScimRouter } from "./scim-router";

vi.mock("@app/lib/config/env", () => ({
  getConfig: () => ({ OTEL_TELEMETRY_COLLECTION_ENABLED: false }),
  getOriginalConfig: () => ({})
}));

vi.mock("@app/lib/telemetry/metrics", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@app/lib/telemetry/metrics")>()),
  recordScimOperationMetric: vi.fn()
}));

// Identity providers parse the SCIM error body, so the router's scoped error handler has to hand a refusal the
// services mark for it to the app error handler as a ScimRequestError, and leave every other error alone.

const ORG_ID = "4f1c6a52-8f0e-4f7e-9d43-2b7f5c1e9a10";
const GROUP_ID = "2b9f6c1e-1f0a-4d6e-9a43-6a3e6f1c2d7b";

type TStubs = {
  listUsers?: () => Promise<unknown>;
  getGroup?: () => Promise<unknown>;
  createGroup?: () => Promise<unknown>;
};

const buildServer = async (stubs: TStubs, authMode = AuthMode.SCIM_TOKEN) => {
  const app = Fastify({ logger: false }).withTypeProvider<ZodTypeProvider>();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  await app.register(fastifyErrHandler);

  app.addHook("onRequest", async (req) => {
    Object.assign(req, { auth: { authMode }, actor: { orgId: ORG_ID } });
  });

  const fail = () => Promise.reject(new Error("not stubbed"));
  await app.register(registerScimRouter as never, {
    prefix: "/api/v1/scim",
    scimUserService: { listUsers: vi.fn().mockImplementation(stubs.listUsers ?? fail) },
    scimGroupService: {
      getGroup: vi.fn().mockImplementation(stubs.getGroup ?? fail),
      createGroup: vi.fn().mockImplementation(stubs.createGroup ?? fail)
    },
    signUpTelemetry: { recordSignUp: vi.fn() }
  });
  await app.ready();
  return app;
};

describe("SCIM router errors", () => {
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
    vi.mocked(recordScimOperationMetric).mockClear();
  });

  test("should answer a marked refusal in the SCIM error body with its status", async () => {
    // Setup
    app = await buildServer({
      getGroup: async () =>
        Promise.reject(new EntityNotFoundError({ message: "Group Not Found", details: scimDetails() }))
    });

    // Action
    const res = await app.inject({ method: "GET", url: `/api/v1/scim/Groups/${GROUP_ID}` });

    // Assert
    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({
      schemas: ["urn:ietf:params:scim:api:messages:2.0:Error"],
      status: 404,
      detail: "Group Not Found"
    });
    expect(res.json()).not.toHaveProperty("statusCode");
  });

  test("should carry the refusal's scimType into the SCIM error body", async () => {
    // Setup
    app = await buildServer({
      listUsers: async () => Promise.reject(invalidScimFilter("The filter 'userName eq' could not be parsed."))
    });

    // Action
    const res = await app.inject({ method: "GET", url: "/api/v1/scim/Users?filter=userName%20eq" });

    // Assert
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({
      status: 400,
      scimType: "invalidFilter",
      detail: "The filter 'userName eq' could not be parsed."
    });
  });

  test("should answer an unmarked refusal in the house body", async () => {
    // Setup
    const message = "Failed to create a SCIM group due to plan restriction. Upgrade plan to create a SCIM group.";
    app = await buildServer({ createGroup: async () => Promise.reject(new RuleViolationError({ message })) });

    // Action
    const res = await app.inject({ method: "POST", url: "/api/v1/scim/Groups", body: { displayName: "Eng" } });

    // Assert
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ statusCode: 400, message });
    expect(res.json()).not.toHaveProperty("schemas");
  });

  test("should record a metered failure as the SCIM error it is answered with", async () => {
    // Setup
    app = await buildServer({
      createGroup: async () =>
        Promise.reject(
          new StateConflictError({ message: "Group with name 'Eng' already exists", details: scimDetails() })
        )
    });

    // Action
    const res = await app.inject({ method: "POST", url: "/api/v1/scim/Groups", body: { displayName: "Eng" } });

    // Assert
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ status: 409, detail: "Group with name 'Eng' already exists" });
    const [[metric]] = vi.mocked(recordScimOperationMetric).mock.calls;
    expect(metric).toMatchObject({ operation: ScimOperation.CreateGroup, outcome: "failure", orgId: ORG_ID });
    expect(metric.error).toBeInstanceOf(ScimRequestError);
  });

  test("should keep the house body for a request without a SCIM token", async () => {
    // Setup
    app = await buildServer({ listUsers: async () => ({}) }, AuthMode.JWT);

    // Action
    const res = await app.inject({ method: "GET", url: "/api/v1/scim/Users" });

    // Assert
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ statusCode: 403 });
    expect(res.json()).not.toHaveProperty("schemas");
  });
});
