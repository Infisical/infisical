import { requestContext } from "@fastify/request-context";

import { ProjectType } from "@app/db/schemas";
import { Project } from "@app/domains/platform/projects/ce/module";
import { RequestContextKey } from "@app/lib/request-context/request-context-keys";

import { findAccessedProjectAuditConfig, recordProjectAccess } from "./project-audit-context";

const store = new Map<string, unknown>();

vi.mock("@fastify/request-context", () => ({
  requestContext: {
    get: (key: string) => store.get(key),
    set: (key: string, value: unknown) => store.set(key, value)
  }
}));

const project = (id: string, auditLogsRetentionDays: number | null) =>
  Project.restore({
    id,
    name: `project-${id}`,
    slug: `project-${id}`,
    orgId: "org-1",
    type: ProjectType.SecretManager,
    auditLogsRetentionDays
  });

const grants = { attributeMap: () => ({}) } as never;

describe("recordProjectAccess", () => {
  beforeEach(() => store.clear());

  test("should keep the audit configuration of every project the request resolved access to", () => {
    // Setup
    recordProjectAccess({ project: project("a", 7), grants });

    // Action
    recordProjectAccess({ project: project("b", null), grants });

    // Assert
    expect(findAccessedProjectAuditConfig("a")).toEqual({ orgId: "org-1", name: "project-a", retentionDays: 7 });
    expect(findAccessedProjectAuditConfig("b")).toEqual({ orgId: "org-1", name: "project-b", retentionDays: null });
    expect(requestContext.get(RequestContextKey.ProjectDetails)).toMatchObject({ id: "b" });
  });

  test("should find nothing for a project the request never resolved", () => {
    // Action
    const config = findAccessedProjectAuditConfig("unseen");

    // Assert
    expect(config).toBeUndefined();
  });
});
