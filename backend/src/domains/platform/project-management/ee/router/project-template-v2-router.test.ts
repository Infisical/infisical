import { z } from "zod";

import { EventType } from "@app/domains/platform/audit-log/ce/module";
import { FakeAuditLogRecorderService } from "@app/domains/platform/audit-log/ce/testing/fake-audit-log-recorder-service";

import type { TProjectTemplateV2Service } from "../services/project-templates-v2/service";
import { registerProjectTemplateV2Router } from "./project-template-v2-router";

type TRoute = {
  schema: { body?: z.ZodTypeAny };
  handler: (req: unknown, res: { status: (code: number) => void }) => Promise<unknown>;
};

const routesOf = async (projectTemplateV2Service: TProjectTemplateV2Service) => {
  const routes = new Map<string, TRoute>();
  const server = {
    route: ({ method, url, schema, handler }: TRoute & { method: string; url: string }) =>
      routes.set(`${method} ${url}`, { schema, handler })
  } as unknown as FastifyZodProvider;
  const auditLogRecorderService = new FakeAuditLogRecorderService();
  await registerProjectTemplateV2Router(server, { projectTemplateV2Service, auditLogRecorderService });
  return { routes, auditLogRecorderService };
};

const actor = { orgId: "org-1", org: { id: "org-1" }, principal: { type: "user", id: "user-1" } };

const view = { id: "template-1", name: "standard", type: "secret-manager", revision: 1 };

describe("Project templates v2 router", () => {
  test("should default every section a create leaves out to no items, with projects allowed their own", async () => {
    // Setup
    const { routes } = await routesOf({} as TProjectTemplateV2Service);
    const { body } = routes.get("POST /")!.schema;

    // Action
    const parsed = body!.parse({ name: "standard", type: "secret-manager" }) as Record<string, unknown>;

    // Assert
    const empty = { strict: false, items: [] };
    expect(parsed.environments).toEqual(empty);
    expect(parsed.accessControl).toEqual({ roles: empty, users: empty, groups: empty, identities: empty });
  });

  test("should require every section and the revision on an update", async () => {
    // Setup
    const { routes } = await routesOf({} as TProjectTemplateV2Service);
    const { body } = routes.get("PUT /:templateId")!.schema;

    // Action
    const result = body!.safeParse({ name: "standard" });

    // Assert
    expect(result.success).toBe(false);
    const paths = result.success ? [] : result.error.issues.map((issue) => issue.path.join("."));
    expect(paths).toEqual(expect.arrayContaining(["revision", "environments", "accessControl"]));
  });

  test("should answer a create with 201 and audit the template by id and name", async () => {
    // Setup
    const projectTemplateV2Service = {
      createTemplate: async () => view
    } as unknown as TProjectTemplateV2Service;
    const { routes, auditLogRecorderService } = await routesOf(projectTemplateV2Service);
    let status = 200;

    // Action
    await routes.get("POST /")!.handler(
      { actor, body: {} },
      {
        status: (code) => {
          status = code;
        }
      }
    );

    // Assert
    expect(status).toBe(201);
    expect(auditLogRecorderService.recorded.map(({ input }) => input.event)).toEqual([
      {
        type: EventType.CREATE_PROJECT_TEMPLATE_V2,
        metadata: { templateId: "template-1", templateName: "standard", type: "secret-manager", revision: 1 }
      }
    ]);
  });
});
