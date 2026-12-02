import { EventType } from "@app/domains/platform/audit-log/ce/module";
import { FakeAuditLogRecorderService } from "@app/domains/platform/audit-log/ce/testing/fake-audit-log-recorder-service";

import type { TProjectRoleService } from "../../ce/services/project-roles/service";
import type { TProjectTemplateService } from "../services/project-templates/service";
import { registerProjectRoleRouter, TProjectRoleRouterDeps } from "./project-role-router";
import { registerProjectTemplateRouter, TProjectTemplateRouterDeps } from "./project-template-router";

type THandler = (req: unknown) => Promise<unknown>;

// Collects each route's handler so a test can call it without a server.
const routesOf = async <D>(register: (server: FastifyZodProvider, deps: D) => Promise<void>, deps: D) => {
  const routes = new Map<string, THandler>();
  const server = {
    route: ({ method, url, handler }: { method: string; url: string; handler: THandler }) =>
      routes.set(`${method} ${url}`, handler)
  } as unknown as FastifyZodProvider;
  await register(server, deps);
  return routes;
};

const actor = { orgId: "org-1", org: { id: "org-1" }, principal: { type: "user", id: "user-1" } };
const noTelemetry = { record: () => {} };

describe("Project Management audit events name what they act on", () => {
  test("should record the role's own slug and name on a permissions-only role update", async () => {
    // Setup
    const auditLogRecorderService = new FakeAuditLogRecorderService();
    const projectRoleService = {
      updateRole: async () => ({ id: "role-1", slug: "reader", name: "Reader", projectId: "project-1" })
    } as unknown as TProjectRoleService;
    const routes = await routesOf(registerProjectRoleRouter, {
      projectRoleService,
      auditLogRecorderService,
      telemetry: noTelemetry
    } as unknown as TProjectRoleRouterDeps);

    // Action
    await routes.get("PATCH /:projectId/roles/:roleId")!({
      actor,
      params: { projectId: "project-1", roleId: "role-1" },
      body: { permissions: [] }
    });

    // Assert
    const [{ input }] = auditLogRecorderService.recorded;
    expect(input.event.type).toBe(EventType.UPDATE_PROJECT_ROLE);
    expect(input.event.metadata).toMatchObject({ roleId: "role-1", slug: "reader", name: "Reader" });
  });

  test("should record the template's name when a template is read", async () => {
    // Setup
    const auditLogRecorderService = new FakeAuditLogRecorderService();
    const projectTemplateService = {
      getTemplateById: async () => ({ id: "template-1", name: "standard", packedRoles: [] })
    } as unknown as TProjectTemplateService;
    const routes = await routesOf(registerProjectTemplateRouter, {
      projectTemplateService,
      auditLogRecorderService,
      telemetry: noTelemetry
    } as unknown as TProjectTemplateRouterDeps);

    // Action
    await routes.get("GET /:templateId")!({ actor, params: { templateId: "template-1" } });

    // Assert
    const [{ input }] = auditLogRecorderService.recorded;
    expect(input.event.type).toBe(EventType.GET_PROJECT_TEMPLATE);
    expect(input.event.metadata).toEqual({ templateId: "template-1", templateName: "standard" });
  });
});
