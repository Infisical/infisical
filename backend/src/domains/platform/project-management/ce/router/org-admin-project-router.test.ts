import { EventType } from "@app/domains/platform/audit-log-core/ce/module";
import { FakeAuditLogRecorderService } from "@app/domains/platform/audit-log-core/ce/testing/fake-audit-log-recorder-service";
import { AuthMode } from "@app/lib/auth/actor-types";

import { registerOrgAdminProjectRouter } from "./org-admin-project-router";
import { TProjectsRouterDeps } from "./types";

type THandler = (req: unknown) => Promise<unknown>;

describe("registerOrgAdminProjectRouter", () => {
  test("should record the project's name when an org admin grants themselves access", async () => {
    // Setup
    const routes = new Map<string, THandler>();
    const server = {
      route: ({ method, url, handler }: { method: string; url: string; handler: THandler }) =>
        routes.set(`${method} ${url}`, handler)
    } as unknown as FastifyZodProvider;
    const auditLogRecorderService = new FakeAuditLogRecorderService();
    await registerOrgAdminProjectRouter(server, {
      projectMembershipService: {
        grantAdminAccessAsOrgAdmin: async () => ({
          membership: { toJSON: () => ({ id: "membership-1", roles: [] }) },
          isNewMember: false,
          project: { id: "project-1", name: "Payments", orgId: "org-1" }
        })
      },
      projectAccessNotifier: { notifyOrgAdminSelfGrant: async () => {} },
      auditLogRecorderService
    } as unknown as TProjectsRouterDeps);

    // Action
    await routes.get("POST /projects/:projectId/grant-admin-access")!({
      actor: { id: "user-1", orgId: "org-1", org: { id: "org-1" }, principal: { type: "user", id: "user-1" } },
      auth: { authMode: AuthMode.JWT, userId: "user-1", user: { username: "ada", email: "ada@example.com" } },
      params: { projectId: "project-1" }
    });

    // Assert
    const [{ input }] = auditLogRecorderService.recorded;
    expect(input.event.type).toBe(EventType.ORG_ADMIN_ACCESS_PROJECT);
    expect(input.event.metadata).toMatchObject({ projectId: "project-1", projectName: "Payments" });
  });
});
