import { randomUUID } from "node:crypto";

import { AccessScope, OrgMembershipRole, OrgMembershipStatus, TableName, TMemberships } from "@app/db/schemas";
import { setupIntegration } from "@app/domains/lib/testing/integration";
import { sealKnexTransaction } from "@app/domains/lib/transactions";
import { ActorRef } from "@app/domains/platform/access-control/ce/module";
import { buildOrganizationsModule } from "@app/domains/platform/organizations/ce/testing/organizations-module";

const ROLLBACK = new Error("rollback");

// Legacy callers (group unlink, super-admin, ghost users) hold a Knex transaction and write org memberships through
// orgMembershipService.within(tx); these pin that the writes share it.
describe("OrgMembershipService.within on Postgres", () => {
  const h = setupIntegration();

  const build = () => buildOrganizationsModule(h.db).orgMembershipService;

  const membershipsOf = (column: "actorUserId" | "actorGroupId", id: string) =>
    h.db(TableName.Membership).where(column, id).select<TMemberships[]>("*");

  const linkedGroup = async () => {
    const owner = await h.factories.organization();
    const [group] = (await h
      .db(TableName.Groups)
      .insert({ orgId: owner.id, name: `group-${randomUUID()}`, slug: `group-${randomUUID()}` })
      .returning("id")) as { id: string }[];
    const [orgMembership] = (await h
      .db(TableName.Membership)
      .insert({ scope: AccessScope.Organization, scopeOrgId: owner.id, actorGroupId: group.id })
      .returning("id")) as { id: string }[];
    await h.db(TableName.MembershipRole).insert({ membershipId: orgMembership.id, role: OrgMembershipRole.Member });
    const { project } = await h.factories.project({ orgId: owner.id, environments: [] });
    const { project: untouched } = await h.factories.project({ orgId: owner.id, environments: [] });
    for (const projectId of [project.id, untouched.id]) {
      // eslint-disable-next-line no-await-in-loop
      await h.db(TableName.Membership).insert({
        scope: AccessScope.Project,
        scopeOrgId: owner.id,
        scopeProjectId: projectId,
        actorGroupId: group.id
      });
    }
    return { orgId: owner.id, groupId: group.id, projectId: project.id, untouchedProjectId: untouched.id };
  };

  test("should unlink a group from the org and the named projects in the caller's transaction", async () => {
    // Setup
    const { orgId, groupId, projectId, untouchedProjectId } = await linkedGroup();
    const service = build();

    // Action
    await h.db.transaction((trx) =>
      service.within(sealKnexTransaction(trx)).unlinkGroup({ orgId, groupId, projectIds: [projectId] })
    );

    // Assert
    const left = await membershipsOf("actorGroupId", groupId);
    expect(left.map((row) => row.scopeProjectId)).toEqual([untouchedProjectId]);
  });

  test("should leave the group linked when the caller's transaction rolls back", async () => {
    // Setup
    const { orgId, groupId, projectId } = await linkedGroup();
    const service = build();

    // Action
    const attempt = h.db.transaction(async (trx) => {
      await service.within(sealKnexTransaction(trx)).unlinkGroup({ orgId, groupId, projectIds: [projectId] });
      throw ROLLBACK;
    });

    // Assert
    await expect(attempt).rejects.toBe(ROLLBACK);
    expect(await membershipsOf("actorGroupId", groupId)).toHaveLength(3);
  });

  test("should add an invited user with the invite address and return the row written", async () => {
    // Setup
    const org = await h.factories.organization();
    const user = await h.factories.user();
    const service = build();

    // Action
    const membership = await h.db.transaction((trx) =>
      service.within(sealKnexTransaction(trx)).addMember({
        orgId: org.id,
        actor: ActorRef.user(user.id),
        roles: [{ role: OrgMembershipRole.Admin, isTemporary: false }],
        customRoleIds: new Map(),
        status: OrgMembershipStatus.Invited,
        inviteEmail: "invitee@example.com"
      })
    );

    // Assert
    const [row] = await membershipsOf("actorUserId", user.id);
    expect(row).toMatchObject({
      id: membership.id,
      scope: AccessScope.Organization,
      scopeOrgId: org.id,
      status: OrgMembershipStatus.Invited,
      inviteEmail: "invitee@example.com",
      isActive: true
    });
    const roles = (await h.db(TableName.MembershipRole).where({ membershipId: row.id }).select("role")) as {
      role: string;
    }[];
    expect(roles.map((role) => role.role)).toEqual([OrgMembershipRole.Admin]);
  });

  test("should write nothing when the caller's transaction rolls back after the add", async () => {
    // Setup
    const org = await h.factories.organization();
    const user = await h.factories.user();
    const service = build();

    // Action
    const attempt = h.db.transaction(async (trx) => {
      await service.within(sealKnexTransaction(trx)).addMember({
        orgId: org.id,
        actor: ActorRef.user(user.id),
        roles: [{ role: OrgMembershipRole.Admin, isTemporary: false }],
        customRoleIds: new Map(),
        status: OrgMembershipStatus.Accepted
      });
      throw ROLLBACK;
    });

    // Assert
    await expect(attempt).rejects.toBe(ROLLBACK);
    expect(await membershipsOf("actorUserId", user.id)).toEqual([]);
  });
});
