import { AccessScope, RESOURCE_SCOPE, TableName } from "@app/db/schemas";
import { MORE_PROJECTS_THAN_BINDS, seedBulkProjects, setupIntegration } from "@app/domains/lib/testing/integration";
import { sealKnexTransaction } from "@app/domains/lib/transactions";

import { accessControlServices } from "../../testing/access-control-services";

describe("Org exit on Postgres", () => {
  const h = setupIntegration();

  // Org exit used to bind every project id of the org (and every revoked membership id) one by one.
  test("should revoke an actor's access across an org with more projects than a query may bind", async () => {
    // Setup
    const { membershipService } = accessControlServices(h.db);
    const { org, admin, project } = await h.newTenant();
    const leaver = await h.factories.user();
    await h.factories.orgMembership({ orgId: org.id, userId: leaver.id });
    await seedBulkProjects(h.db, {
      templateProjectId: project.id,
      orgId: org.id,
      userId: leaver.id,
      count: MORE_PROJECTS_THAN_BINDS,
      prefix: "exit"
    });
    const [last] = await h.db(TableName.Project).where({ orgId: org.id }).orderBy("name", "desc").limit(1).select("id");
    await h
      .db(TableName.Project)
      .where({ id: last.id })
      .update({ deleteAfter: new Date(Date.now() + 86_400_000) });
    await h.db(TableName.AdditionalPrivilege).insert({
      name: "kept-out",
      actorUserId: leaver.id,
      projectId: last.id,
      permissions: JSON.stringify([])
    });
    await h.db(TableName.Membership).insert({
      scope: RESOURCE_SCOPE,
      scopeOrgId: org.id,
      scopeProjectId: project.id,
      scopeResourceType: "pki-application",
      scopeResourceId: project.id,
      actorUserId: leaver.id,
      isActive: true
    });

    // Action
    const result = await h.db.transaction(async (trx) => {
      const memberships = membershipService.within(sealKnexTransaction(trx));
      const projects = await memberships.revokeProjectAccessInOrgs({
        orgIds: [org.id],
        userIds: [leaver.id],
        identityIds: []
      });
      const resources = await memberships.removeResourceMembershipsInOrgs({
        orgIds: [org.id],
        userIds: [leaver.id],
        identityIds: []
      });
      return { projects: projects.removed.length, resources: resources.removed.length };
    });

    // Assert
    expect(result).toEqual({ projects: MORE_PROJECTS_THAN_BINDS, resources: 1 });
    expect(
      await h.db(TableName.Membership).where({ actorUserId: leaver.id, scope: AccessScope.Project }).count("* as n")
    ).toEqual([{ n: "0" }]);
    expect(await h.db(TableName.AdditionalPrivilege).where({ actorUserId: leaver.id })).toEqual([]);
    expect(
      await h.db(TableName.Membership).where({ actorUserId: admin.id, scope: AccessScope.Project }).count("* as n")
    ).toEqual([{ n: "1" }]);
  }, 180_000);
});
