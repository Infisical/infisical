import { MORE_PROJECTS_THAN_BINDS, seedBulkProjects, setupIntegration } from "@app/domains/lib/testing/integration";
import {
  actorContext,
  actorOrg,
  userPrincipal
} from "@app/domains/platform/organizations/ce/testing/actor-context-fixture";

import { buildProjectManagementModule } from "../../testing/project-management-module";

describe("ProjectReadsService on Postgres", () => {
  const h = setupIntegration();

  // An org this size would push every project id into one query if a read bound them one by one.
  test("should list, search and page a member's projects in an org with more projects than a query may bind", async () => {
    // Setup
    const { projectReadsService } = buildProjectManagementModule(h.db).projectManagement;
    const { org, admin, project } = await h.newTenant();
    await seedBulkProjects(h.db, {
      templateProjectId: project.id,
      orgId: org.id,
      userId: admin.id,
      count: MORE_PROJECTS_THAN_BINDS,
      prefix: "bulk"
    });
    const total = MORE_PROJECTS_THAN_BINDS + 1;
    const actor = actorContext({
      principal: userPrincipal({ id: admin.id, username: admin.username, email: admin.email ?? null }),
      org: actorOrg({ id: org.id, name: org.name })
    });

    // Action
    const firstPage = await projectReadsService.listProjects({ actor, includeRoles: true, limit: 2, offset: 0 });
    const lastPage = await projectReadsService.listProjects({
      actor,
      includeRoles: false,
      limit: 2,
      offset: total - 1
    });
    const everything = await projectReadsService.listProjects({ actor, includeRoles: false });
    const searched = await projectReadsService.searchProjects({ actor, name: "bulk-0000", limit: 5, offset: 0 });
    const accessible = await projectReadsService.listAccessibleWithSubOrgs({ userId: admin.id, orgId: org.id });

    // Assert
    expect(firstPage.totalCount).toBe(total);
    expect(firstPage.projects.map((p) => p.name)).toEqual(["bulk-000001", "bulk-000002"]);
    expect(firstPage.projects[0].roles?.length).toBeGreaterThan(0);
    expect(lastPage).toMatchObject({ totalCount: total });
    expect(lastPage.projects).toHaveLength(1);
    expect(everything.projects).toHaveLength(total);
    expect(searched.totalCount).toBe(99);
    expect(searched.projects.every((p) => p.isMember && p.isDirectMember)).toBe(true);
    expect(accessible).toHaveLength(total);
  }, 180_000);
});
