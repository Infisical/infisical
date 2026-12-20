import Fastify, { FastifyInstance } from "fastify";

import { EventType } from "@app/domains/platform/audit-log-core/ce/module";
import { AuthMode } from "@app/lib/auth/actor-types";
import { fastifyErrHandler } from "@app/server/plugins/error-handler";
import { serializerCompiler, validatorCompiler, ZodTypeProvider } from "@app/server/plugins/fastify-zod";

import { AuthTemplateMethod } from "../../ce/services/dependencies";
import { registerIdentityTemplateRouter } from "./identity-template-router";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

vi.mock("@app/lib/config/env", () => ({
  getConfig: () => ({ OTEL_TELEMETRY_COLLECTION_ENABLED: false }),
  getOriginalConfig: () => ({})
}));

const ORG_ID = "6a1d1c1e-4f0b-4a39-9a43-6f1b0b7a2c11";
const ACTOR = { orgId: ORG_ID, org: { id: ORG_ID }, principal: { type: "user", id: "user-1" } };
const TEMPLATE_ID = "0e0f3b6c-8a4f-4c55-9d2e-1f7f6f3b9d20";

const ldapTemplate = (name: string) => ({
  id: TEMPLATE_ID,
  orgId: ACTOR.orgId,
  name,
  authMethod: AuthTemplateMethod.Ldap,
  createdAt: new Date("2026-01-01T00:00:00Z"),
  updatedAt: new Date("2026-01-02T00:00:00Z"),
  templateFields: {
    url: "ldaps://ldap.example.com",
    bindDN: "cn=admin",
    searchBase: "dc=example",
    hasBindPass: true
  }
});

const propagation = (authMethod: AuthTemplateMethod, count: number) => ({
  authMethod,
  templateId: TEMPLATE_ID,
  templateName: "old-name",
  identities: Array.from({ length: count }, (_, i) => ({ identityId: `identity-${i}`, identityName: `name-${i}` }))
});

const buildServer = async (authTemplateService: Record<string, unknown>) => {
  const app = Fastify({ logger: false }).withTypeProvider<ZodTypeProvider>();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.addHook("onRequest", async (req) => {
    Object.assign(req, { auth: { authMode: AuthMode.JWT }, actor: ACTOR });
  });
  await app.register(fastifyErrHandler);
  const deps = { authTemplateService, auditLogRecorderService: { record: vi.fn() } };
  await app.register(registerIdentityTemplateRouter as never, { prefix: "/api/v1/identity-templates", ...deps });
  await app.ready();
  return { app, deps };
};

const recordedEvents = (record: ReturnType<typeof vi.fn>) =>
  record.mock.calls.map(([, { event }]) => event as { type: EventType; metadata: Record<string, unknown> });

describe("PATCH /identity-templates/:templateId", () => {
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  test.each([
    [AuthTemplateMethod.Ldap, EventType.UPDATE_IDENTITY_LDAP_AUTH],
    [AuthTemplateMethod.Oidc, EventType.UPDATE_IDENTITY_OIDC_AUTH],
    [AuthTemplateMethod.Kubernetes, EventType.UPDATE_IDENTITY_KUBENETES_AUTH]
  ])(
    "should audit each linked %s config as an auth update before the template update",
    async (authMethod, configEvent) => {
      // Setup
      const built = await buildServer({
        updateTemplate: vi.fn().mockResolvedValue({
          template: ldapTemplate("new-name"),
          propagation: propagation(authMethod, 2)
        })
      });
      app = built.app;

      // Action
      const response = await app.inject({
        method: "PATCH",
        url: `/api/v1/identity-templates/${TEMPLATE_ID}`,
        payload: { name: "new-name" }
      });

      // Assert
      expect(response.statusCode).toBe(200);
      expect(recordedEvents(built.deps.auditLogRecorderService.record)).toEqual([
        {
          type: configEvent,
          metadata: {
            identityId: "identity-0",
            identityName: "name-0",
            templateId: TEMPLATE_ID,
            templateName: "old-name"
          }
        },
        {
          type: configEvent,
          metadata: {
            identityId: "identity-1",
            identityName: "name-1",
            templateId: TEMPLATE_ID,
            templateName: "old-name"
          }
        },
        {
          type: EventType.MACHINE_IDENTITY_AUTH_TEMPLATE_UPDATE,
          metadata: { templateId: TEMPLATE_ID, name: "new-name" }
        }
      ]);
    }
  );

  test("should answer the template with its secrets redacted to presence flags", async () => {
    // Setup
    const built = await buildServer({
      updateTemplate: vi.fn().mockResolvedValue({
        template: ldapTemplate("new-name"),
        propagation: propagation(AuthTemplateMethod.Ldap, 0)
      })
    });
    app = built.app;

    // Action
    const response = await app.inject({
      method: "PATCH",
      url: `/api/v1/identity-templates/${TEMPLATE_ID}`,
      payload: { templateFields: { searchBase: "dc=example" } }
    });

    // Assert
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      id: TEMPLATE_ID,
      name: "new-name",
      authMethod: AuthTemplateMethod.Ldap,
      templateFields: {
        url: "ldaps://ldap.example.com",
        bindDN: "cn=admin",
        searchBase: "dc=example",
        hasBindPass: true
      }
    });
    expect(response.json<{ templateFields: Record<string, unknown> }>().templateFields).not.toHaveProperty("bindPass");
  });

  test("should refuse a patch field that belongs to no auth method before calling the service", async () => {
    // Setup
    const updateTemplate = vi.fn();
    const built = await buildServer({ updateTemplate });
    app = built.app;

    // Action
    const response = await app.inject({
      method: "PATCH",
      url: `/api/v1/identity-templates/${TEMPLATE_ID}`,
      payload: { templateFields: { bindDn: "cn=admin" } }
    });

    // Assert
    expect(response.statusCode).toBe(422);
    expect(updateTemplate).not.toHaveBeenCalled();
  });
});

describe("DELETE /identity-templates/:templateId", () => {
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  test("should audit each unlinked config, then the delete, and answer the deleted message", async () => {
    // Setup
    const built = await buildServer({
      deleteTemplate: vi.fn().mockResolvedValue({
        template: { id: TEMPLATE_ID, name: "old-name" },
        propagation: propagation(AuthTemplateMethod.Oidc, 1)
      })
    });
    app = built.app;

    // Action
    const response = await app.inject({ method: "DELETE", url: `/api/v1/identity-templates/${TEMPLATE_ID}` });

    // Assert
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ message: "Template deleted successfully" });
    expect(recordedEvents(built.deps.auditLogRecorderService.record).map(({ type }) => type)).toEqual([
      EventType.UPDATE_IDENTITY_OIDC_AUTH,
      EventType.MACHINE_IDENTITY_AUTH_TEMPLATE_DELETE
    ]);
  });
});

describe("POST /identity-templates/:templateId/delete-usage", () => {
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  test("should audit each unlinked config as the editor and answer an empty 200", async () => {
    // Setup
    const unlinkTemplateUsages = vi.fn().mockResolvedValue(propagation(AuthTemplateMethod.Kubernetes, 2));
    const built = await buildServer({ unlinkTemplateUsages });
    app = built.app;

    // Action
    const response = await app.inject({
      method: "POST",
      url: `/api/v1/identity-templates/${TEMPLATE_ID}/delete-usage`,
      payload: { identityIds: ["identity-0", "identity-1"] }
    });

    // Assert
    expect(response.statusCode).toBe(200);
    expect(response.body).toBe("");
    expect(unlinkTemplateUsages).toHaveBeenCalledWith({
      actor: ACTOR,
      templateId: TEMPLATE_ID,
      identityIds: ["identity-0", "identity-1"]
    });
    expect(built.deps.auditLogRecorderService.record.mock.calls.map(([actor]) => actor as unknown)).toEqual([
      ACTOR,
      ACTOR
    ]);
    expect(recordedEvents(built.deps.auditLogRecorderService.record).map(({ type }) => type)).toEqual([
      EventType.UPDATE_IDENTITY_KUBENETES_AUTH,
      EventType.UPDATE_IDENTITY_KUBENETES_AUTH
    ]);
  });
});
