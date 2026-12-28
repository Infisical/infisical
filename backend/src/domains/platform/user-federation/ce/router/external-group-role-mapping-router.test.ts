import Fastify, { FastifyInstance } from "fastify";
import { vi } from "vitest";

import { PermissionDeniedError } from "@app/domains/lib/errors";
import { EventType } from "@app/domains/platform/audit-log-core/ce/module";
import { AuthMode } from "@app/lib/auth/actor-types";
import { serializerCompiler, validatorCompiler, ZodTypeProvider } from "@app/server/plugins/fastify-zod";

import { registerExternalGroupRoleMappingRouter } from "./external-group-role-mapping-router";

// The audit event records what the service accepted, so the handler has to settle the service call
// before writing it. Returning the pending promise instead still produces the right response, which
// is why this is pinned at the route: the service tests cannot see the ordering.

const URL = "/api/v1/scim/group-org-role-mappings";
const refused = () => new PermissionDeniedError({ message: "Failed to map group 'g' to role 'admin'" });

const buildServer = async ({ list, replace }: { list: () => Promise<unknown>; replace: () => Promise<unknown> }) => {
  const record = vi.fn().mockResolvedValue(undefined);

  const app = Fastify({ logger: false }).withTypeProvider<ZodTypeProvider>();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  app.addHook("onRequest", async (req) => {
    Object.assign(req, {
      auth: { authMode: AuthMode.JWT },
      actor: { orgId: "org-id" }
    });
  });

  await app.register(registerExternalGroupRoleMappingRouter as never, {
    prefix: URL,
    externalGroupRoleMappingsService: {
      list: vi.fn().mockImplementation(list),
      replace: vi.fn().mockImplementation(replace)
    },
    auditLogRecorderService: { record }
  });
  await app.ready();

  return { app, record };
};

const auditedTypes = (record: ReturnType<typeof vi.fn>) =>
  record.mock.calls.map(([, input]) => (input as { event: { type: EventType } }).event.type);

describe("external group org role mapping routes", () => {
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  test("a refused update is not audited", async () => {
    // Setup
    const server = await buildServer({ list: async () => [], replace: async () => Promise.reject(refused()) });
    app = server.app;

    // Action
    const res = await app.inject({
      method: "PUT",
      url: URL,
      body: { mappings: [{ groupName: "g", roleSlug: "admin" }] }
    });

    // Assert
    expect(res.statusCode).toBeGreaterThanOrEqual(400);
    expect(server.record).not.toHaveBeenCalled();
  });

  test("an accepted update is audited once, after the service settles", async () => {
    // Setup
    const order: string[] = [];
    const server = await buildServer({
      list: async () => [],
      replace: async () => {
        await new Promise((resolve) => {
          setTimeout(resolve, 10);
        });
        order.push("service");
        return [];
      }
    });
    app = server.app;
    server.record.mockImplementation(async () => {
      order.push("audit");
    });

    // Action
    const res = await app.inject({
      method: "PUT",
      url: URL,
      body: { mappings: [{ groupName: "g", roleSlug: "no-access" }] }
    });

    // Assert
    expect(res.statusCode).toBe(200);
    expect(auditedTypes(server.record)).toEqual([EventType.UPDATE_EXTERNAL_GROUP_ORG_ROLE_MAPPINGS]);
    expect(order).toEqual(["service", "audit"]);
  });

  test("a refused read is not audited", async () => {
    // Setup
    const server = await buildServer({ list: async () => Promise.reject(refused()), replace: async () => [] });
    app = server.app;

    // Action
    const res = await app.inject({ method: "GET", url: URL });

    // Assert
    expect(res.statusCode).toBeGreaterThanOrEqual(400);
    expect(server.record).not.toHaveBeenCalled();
  });

  test("an accepted read is audited once", async () => {
    // Setup
    const server = await buildServer({ list: async () => [], replace: async () => [] });
    app = server.app;

    // Action
    const res = await app.inject({ method: "GET", url: URL });

    // Assert
    expect(res.statusCode).toBe(200);
    expect(auditedTypes(server.record)).toEqual([EventType.GET_EXTERNAL_GROUP_ORG_ROLE_MAPPINGS]);
  });
});
