import { OrgMembershipStatus, TableName } from "@app/db/schemas";
import { setupIntegration } from "@app/domains/lib/testing/integration";

import { agentVaultProxyDALFactory } from "./agent-vault-proxy-dal";

describe("agentVaultProxyDAL.findMemberRootOrgs", () => {
  const h = setupIntegration();

  test("should list only root orgs where the membership is accepted and active", async () => {
    // Setup
    const user = await h.factories.user();
    const [active, deactivated, invited, root] = await Promise.all([
      h.factories.organization(),
      h.factories.organization(),
      h.factories.organization(),
      h.factories.organization()
    ]);
    const sub = await h.factories.organization({ rootOrgId: root.id, parentOrgId: root.id });
    await h.factories.orgMembership({ orgId: active.id, userId: user.id });
    const deactivatedMembership = await h.factories.orgMembership({ orgId: deactivated.id, userId: user.id });
    const invitedMembership = await h.factories.orgMembership({ orgId: invited.id, userId: user.id });
    await h.factories.orgMembership({ orgId: sub.id, userId: user.id });
    await h.db(TableName.Membership).where({ id: deactivatedMembership.id }).update({ isActive: false });
    await h
      .db(TableName.Membership)
      .where({ id: invitedMembership.id })
      .update({ status: OrgMembershipStatus.Invited });

    // Action
    const orgs = await agentVaultProxyDALFactory(h.db).findMemberRootOrgs(user.id);

    // Assert
    expect(orgs).toEqual([{ id: active.id, name: active.name }]);
  });
});
