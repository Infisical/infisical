import { randomUUID } from "node:crypto";

import { AccessScope, OrgMembershipRole, TableName, TMemberships } from "@app/db/schemas";
import { setupIntegration } from "@app/domains/lib/testing/integration";
import { sealKnexTransaction } from "@app/domains/lib/transactions";
import { buildOrganizationsModule } from "@app/domains/platform/organizations/ce/testing/organizations-module";

const ROLLBACK = new Error("rollback");

// The legacy group unlink writes through within(tx). The writes must share its tx.
describe("OrgGroupMembershipService.within on Postgres", () => {
  const h = setupIntegration();

  const build = () => buildOrganizationsModule(h.db).orgGroupMembershipService;

  const membershipsOf = (groupId: string) =>
    h.db(TableName.Membership).where("actorGroupId", groupId).select<TMemberships[]>("*");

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
    const left = await membershipsOf(groupId);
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
    expect(await membershipsOf(groupId)).toHaveLength(3);
  });
});
