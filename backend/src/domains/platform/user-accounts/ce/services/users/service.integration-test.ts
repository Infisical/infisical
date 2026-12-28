import { randomUUID } from "node:crypto";

import { AccessScope, OrgMembershipStatus, TableName } from "@app/db/schemas";
import { setupIntegration } from "@app/domains/lib/testing/integration";

import { buildUserAccountsModule } from "../../testing/user-accounts-module";

describe("UserService.listAccountsWithEmail on Postgres", () => {
  const h = setupIntegration();

  test("should list every account with the email and its direct org memberships in any status, once per slug", async () => {
    // Setup
    const { userService } = buildUserAccountsModule(h.db);
    const email = `shared-${randomUUID()}@integration.test`;
    const mine = await h.factories.user({ email, username: `mine-${email}` });
    const other = await h.factories.user({ email, username: `other-${email}` });
    const root = await h.factories.organization();
    const invitedTo = await h.factories.organization();
    const sub = await h.factories.organization({ rootOrgId: root.id, parentOrgId: root.id });
    const viaGroup = await h.factories.organization();
    const otherRoot = await h.factories.organization();
    const sameSlugSub = await h.factories.organization({
      rootOrgId: otherRoot.id,
      parentOrgId: otherRoot.id,
      slug: sub.slug
    });
    const membership = (scopeOrgId: string, actorUserId: string, status: string, isActive = true) => ({
      scope: AccessScope.Organization,
      scopeOrgId,
      actorUserId,
      status,
      isActive
    });
    await h
      .db(TableName.Membership)
      .insert([
        membership(root.id, mine.id, OrgMembershipStatus.Accepted),
        membership(invitedTo.id, mine.id, OrgMembershipStatus.Invited, false),
        membership(sub.id, mine.id, OrgMembershipStatus.Accepted),
        membership(sameSlugSub.id, mine.id, OrgMembershipStatus.Accepted)
      ]);
    const [group] = await h
      .db(TableName.Groups)
      .insert({ orgId: viaGroup.id, name: `g-${randomUUID()}`, slug: `g-${randomUUID()}` })
      .returning("*");
    await h.db(TableName.UserGroupMembership).insert({ groupId: group.id, userId: other.id });
    await h
      .db(TableName.Membership)
      .insert({ scope: AccessScope.Organization, scopeOrgId: viaGroup.id, actorGroupId: group.id, isActive: true });

    // Action
    const accounts = await userService.listAccountsWithEmail({ userId: mine.id, email });

    // Assert
    const byId = new Map(accounts.map((account) => [account.id, account]));
    expect(accounts).toHaveLength(2);
    expect(byId.get(mine.id)?.isMyAccount).toBe(true);
    expect(byId.get(other.id)).toMatchObject({ isMyAccount: false, organizations: [], email });
    const myOrgs = byId.get(mine.id)?.organizations ?? [];
    expect(myOrgs.map((org) => org.slug).sort()).toEqual([root.slug, invitedTo.slug, sub.slug].sort());
    expect(myOrgs.find((org) => org.slug === root.slug)?.name).toBe(root.name);
  });
});
