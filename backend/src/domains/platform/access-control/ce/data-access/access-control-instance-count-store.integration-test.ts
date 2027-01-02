import { randomUUID } from "node:crypto";

import { AccessScope, OrgMembershipRole, OrgMembershipStatus, TableName } from "@app/db/schemas";
import { poolStoreConnection } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";

import { Role, TRoleOwner } from "../models/role";
import { AccessControlInstanceCountStore } from "./access-control-instance-count-store";
import { RoleStore } from "./role-store";

describe("AccessControlInstanceCountStore.getInstanceCounts", () => {
  const h = setupIntegration({ freshDatabase: true });

  const build = () => new AccessControlInstanceCountStore(poolStoreConnection(h.db, () => h.db));

  const insertRole = (owner: TRoleOwner, slug: string) =>
    new RoleStore(poolStoreConnection(h.db)).insert(Role.create({ owner, name: slug, slug, rules: [] }));

  test("should count groups and custom roles by scope, leaving built-in slugs out", async () => {
    // Setup
    const { org, project } = await h.newTenant();
    const before = await build().getInstanceCounts();
    await h.db(TableName.Groups).insert({ orgId: org.id, name: "group", slug: `group-${randomUUID()}` });
    await insertRole({ orgId: org.id }, "org-custom");
    await insertRole({ orgId: org.id }, OrgMembershipRole.Admin);
    await insertRole({ projectId: project.id }, "project-custom-a");
    await insertRole({ projectId: project.id }, "project-custom-b");
    await insertRole({ projectId: project.id }, OrgMembershipRole.Member);

    // Action
    const after = await build().getInstanceCounts();

    // Assert
    expect(after.groups - before.groups).toBe(1);
    expect(after.customOrgRoles - before.customOrgRoles).toBe(1);
    expect(after.customProjectRoles - before.customProjectRoles).toBe(2);
  });

  test("should count only accepted user memberships per org", async () => {
    // Setup
    const { org, project } = await h.newTenant();
    const second = await h.factories.user();
    await h.factories.orgMembership({ orgId: org.id, userId: second.id });
    const invited = await h.factories.user();
    await h.db(TableName.Membership).insert({
      scope: AccessScope.Organization,
      scopeOrgId: org.id,
      actorUserId: invited.id,
      status: OrgMembershipStatus.Invited
    });
    await h.factories.projectMembership({ orgId: org.id, projectId: project.id, userId: second.id });
    const [group] = await h
      .db(TableName.Groups)
      .insert({ orgId: org.id, name: "member-group", slug: `group-${randomUUID()}` })
      .returning("*");
    await h.db(TableName.Membership).insert({
      scope: AccessScope.Organization,
      scopeOrgId: org.id,
      actorGroupId: group.id,
      status: OrgMembershipStatus.Accepted
    });

    // Action
    const counts = await build().getInstanceCounts();

    // Assert
    expect(counts.acceptedUsersByOrg.find((row) => row.orgId === org.id)).toEqual({ orgId: org.id, users: 2 });
  });
});
