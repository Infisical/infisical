import { randomUUID } from "node:crypto";

import { AccessScope, OrgMembershipRole, OrgMembershipStatus, TableName } from "@app/db/schemas";
import { setupIntegration } from "@app/domains/lib/testing/integration";

import { buildUserAccountsModule } from "../../testing/user-accounts-module";

describe("AccountDeletionService.getEligibility on Postgres", () => {
  const h = setupIntegration();

  const eligibilityOf = (userId: string) => buildUserAccountsModule(h.db).accountDeletionService.getEligibility(userId);

  const addMembership = async ({
    orgId,
    userId,
    groupId,
    role = OrgMembershipRole.Member,
    isTemporary = false,
    isActive = true,
    status = userId ? OrgMembershipStatus.Accepted : null
  }: {
    orgId: string;
    userId?: string;
    groupId?: string;
    role?: string;
    isTemporary?: boolean;
    isActive?: boolean;
    status?: string | null;
  }) => {
    const [membership] = await h
      .db(TableName.Membership)
      .insert({
        scope: AccessScope.Organization,
        scopeOrgId: orgId,
        actorUserId: userId ?? null,
        actorGroupId: groupId ?? null,
        status,
        isActive
      })
      .returning("id");
    await h.db(TableName.MembershipRole).insert({
      membershipId: membership.id,
      role,
      isTemporary,
      ...(isTemporary ? { temporaryMode: "relative", temporaryRange: "1h", temporaryAccessStartTime: new Date() } : {})
    });
  };

  const newGroup = async (orgId: string, memberIds: string[], isPending = false) => {
    const [group] = await h
      .db(TableName.Groups)
      .insert({ orgId, name: `group-${randomUUID()}`, slug: `group-${randomUUID()}` })
      .returning("*");
    if (memberIds.length) {
      await h
        .db(TableName.UserGroupMembership)
        .insert(memberIds.map((userId) => ({ groupId: group.id, userId, isPending })));
    }
    await addMembership({ orgId, groupId: group.id });
    return group.id as string;
  };

  const newSubOrg = (rootOrgId: string) => h.factories.organization({ rootOrgId, parentOrgId: rootOrgId });

  const lastMemberIds = async (userId: string) =>
    (await eligibilityOf(userId)).lastMemberOrganizations.map((org) => org.id).sort();

  const lastAdminIds = async (userId: string) =>
    (await eligibilityOf(userId)).lastAdminOrganizations.map((org) => org.id).sort();

  describe("last member orgs", () => {
    test("should list a root org whose only member is the user, with its name", async () => {
      // Setup
      const user = await h.factories.user();
      const org = await h.factories.organization();
      await addMembership({ orgId: org.id, userId: user.id, role: OrgMembershipRole.Admin });

      // Action
      const eligibility = await eligibilityOf(user.id);

      // Assert
      expect(eligibility.lastMemberOrganizations).toEqual([{ id: org.id, name: org.name }]);
    });

    test("should keep an org another member can sign in to, and ignore invited and deactivated members", async () => {
      // Setup
      const user = await h.factories.user();
      const shared = await h.factories.organization();
      const soleWithInactive = await h.factories.organization();
      await addMembership({ orgId: shared.id, userId: user.id });
      await addMembership({ orgId: shared.id, userId: (await h.factories.user()).id });
      await addMembership({ orgId: soleWithInactive.id, userId: user.id });
      await addMembership({
        orgId: soleWithInactive.id,
        userId: (await h.factories.user()).id,
        role: OrgMembershipRole.Admin,
        status: OrgMembershipStatus.Invited
      });
      await addMembership({ orgId: soleWithInactive.id, userId: (await h.factories.user()).id, isActive: false });

      // Action
      const orgIds = await lastMemberIds(user.id);

      // Assert
      expect(orgIds).toEqual([soleWithInactive.id]);
    });

    test("should count another member whose row has no status", async () => {
      // Setup
      const user = await h.factories.user();
      const org = await h.factories.organization();
      await addMembership({ orgId: org.id, userId: user.id });
      await addMembership({ orgId: org.id, userId: (await h.factories.user()).id, status: null });

      // Action
      const orgIds = await lastMemberIds(user.id);

      // Assert
      expect(orgIds).toEqual([]);
    });

    test("should keep a root org someone else reaches through a sub-org, and never list a sub-org", async () => {
      // Setup
      const user = await h.factories.user();
      const root = await h.factories.organization();
      const subOrg = await newSubOrg(root.id);
      const otherRoot = await h.factories.organization();
      const otherSubOrg = await newSubOrg(otherRoot.id);
      await addMembership({ orgId: root.id, userId: user.id });
      await addMembership({ orgId: subOrg.id, userId: (await h.factories.user()).id });
      await addMembership({ orgId: otherSubOrg.id, userId: user.id });

      // Action
      const orgIds = await lastMemberIds(user.id);

      // Assert
      expect(orgIds).toEqual([]);
    });

    test("should not list an org the user was deactivated in or is only invited to", async () => {
      // Setup
      const user = await h.factories.user();
      await addMembership({ orgId: (await h.factories.organization()).id, userId: user.id, isActive: false });
      await addMembership({
        orgId: (await h.factories.organization()).id,
        userId: user.id,
        status: OrgMembershipStatus.Invited
      });

      // Action
      const orgIds = await lastMemberIds(user.id);

      // Assert
      expect(orgIds).toEqual([]);
    });

    test("should not count a ghost user as someone who can sign in", async () => {
      // Setup
      const org = await h.factories.organization();
      const user = await h.factories.user();
      const ghost = await h.factories.user({ isGhost: true });
      await addMembership({ orgId: org.id, userId: user.id, role: OrgMembershipRole.Admin });
      await addMembership({ orgId: org.id, userId: ghost.id, role: OrgMembershipRole.Admin });

      // Action
      const orgIds = await lastMemberIds(user.id);

      // Assert
      expect(orgIds).toEqual([org.id]);
    });

    test("should find a member past more ghosts than one page holds", async () => {
      // Setup
      const user = await h.factories.user();
      const withMember = await h.factories.organization();
      const ghostsOnly = await h.factories.organization();
      const ghosts = await Promise.all(Array.from({ length: 150 }, () => h.factories.user({ isGhost: true })));
      await addMembership({ orgId: withMember.id, userId: user.id });
      await addMembership({ orgId: ghostsOnly.id, userId: user.id });
      await h.db(TableName.Membership).insert(
        [withMember, ghostsOnly].flatMap((org) =>
          ghosts.map((ghost) => ({
            scope: AccessScope.Organization,
            scopeOrgId: org.id,
            actorUserId: ghost.id,
            status: OrgMembershipStatus.Accepted,
            isActive: true
          }))
        )
      );
      await addMembership({ orgId: withMember.id, userId: (await h.factories.user()).id });

      // Action
      const orgIds = await lastMemberIds(user.id);

      // Assert
      expect(orgIds).toEqual([ghostsOnly.id]);
    });

    test("should keep an org someone else reaches through a group, and list it while the group is empty", async () => {
      // Setup
      const withMember = await h.factories.organization();
      const empty = await h.factories.organization();
      const user = await h.factories.user();
      const other = await h.factories.user();
      await addMembership({ orgId: withMember.id, userId: user.id });
      await addMembership({ orgId: empty.id, userId: user.id });
      await newGroup(withMember.id, [other.id]);
      await newGroup(empty.id, [user.id]);

      // Action
      const orgIds = await lastMemberIds(user.id);

      // Assert
      expect(orgIds).toEqual([empty.id]);
    });

    test("should count a pending group member and a group in a sub-org, but not a ghost in a group", async () => {
      // Setup
      const user = await h.factories.user();
      const pending = await h.factories.organization();
      const viaSubOrg = await h.factories.organization();
      const ghostGroup = await h.factories.organization();
      for (const org of [pending, viaSubOrg, ghostGroup]) {
        // eslint-disable-next-line no-await-in-loop
        await addMembership({ orgId: org.id, userId: user.id });
      }
      await newGroup(pending.id, [(await h.factories.user()).id], true);
      await newGroup((await newSubOrg(viaSubOrg.id)).id, [(await h.factories.user()).id]);
      await newGroup(ghostGroup.id, [(await h.factories.user({ isGhost: true })).id]);

      // Action
      const orgIds = await lastMemberIds(user.id);

      // Assert
      expect(orgIds).toEqual([ghostGroup.id]);
    });
  });

  describe("last admin orgs", () => {
    test("should list the orgs and sub-orgs whose other members are not admins", async () => {
      // Setup
      const user = await h.factories.user();
      const root = await h.factories.organization();
      const subOrg = await newSubOrg(root.id);
      await addMembership({ orgId: root.id, userId: user.id, role: OrgMembershipRole.Admin });
      await addMembership({ orgId: root.id, userId: (await h.factories.user()).id });
      await addMembership({ orgId: subOrg.id, userId: user.id, role: OrgMembershipRole.Admin });

      // Action
      const eligibility = await eligibilityOf(user.id);

      // Assert
      expect(eligibility.lastAdminOrganizations.sort((a, b) => a.name.localeCompare(b.name))).toEqual(
        [
          { id: root.id, name: root.name },
          { id: subOrg.id, name: subOrg.name }
        ].sort((a, b) => a.name.localeCompare(b.name))
      );
    });

    test("should not list an org with another active admin, and not count a deactivated one", async () => {
      // Setup
      const user = await h.factories.user();
      const withAdmin = await h.factories.organization();
      const withDeactivatedAdmin = await h.factories.organization();
      await addMembership({ orgId: withAdmin.id, userId: user.id, role: OrgMembershipRole.Admin });
      await addMembership({
        orgId: withAdmin.id,
        userId: (await h.factories.user()).id,
        role: OrgMembershipRole.Admin
      });
      await addMembership({ orgId: withDeactivatedAdmin.id, userId: user.id, role: OrgMembershipRole.Admin });
      await addMembership({ orgId: withDeactivatedAdmin.id, userId: (await h.factories.user()).id });
      await addMembership({
        orgId: withDeactivatedAdmin.id,
        userId: (await h.factories.user()).id,
        role: OrgMembershipRole.Admin,
        isActive: false
      });

      // Action
      const orgIds = await lastAdminIds(user.id);

      // Assert
      expect(orgIds).toEqual([withDeactivatedAdmin.id]);
    });

    test("should count an invited admin as another admin", async () => {
      // Setup
      const user = await h.factories.user();
      const org = await h.factories.organization();
      await addMembership({ orgId: org.id, userId: user.id, role: OrgMembershipRole.Admin });
      await addMembership({ orgId: org.id, userId: (await h.factories.user()).id });
      await addMembership({
        orgId: org.id,
        userId: (await h.factories.user()).id,
        role: OrgMembershipRole.Admin,
        status: OrgMembershipStatus.Invited
      });

      // Action
      const orgIds = await lastAdminIds(user.id);

      // Assert
      expect(orgIds).toEqual([]);
    });

    test("should not list an org where the user is not an active, accepted admin", async () => {
      // Setup
      const user = await h.factories.user();
      const orgs = await Promise.all([1, 2, 3].map(() => h.factories.organization()));
      await addMembership({ orgId: orgs[0].id, userId: user.id });
      await addMembership({ orgId: orgs[1].id, userId: user.id, role: OrgMembershipRole.Admin, isActive: false });
      await addMembership({
        orgId: orgs[2].id,
        userId: user.id,
        role: OrgMembershipRole.Admin,
        status: OrgMembershipStatus.Invited
      });
      await Promise.all(
        orgs.map(async (org) => addMembership({ orgId: org.id, userId: (await h.factories.user()).id }))
      );

      // Action
      const orgIds = await lastAdminIds(user.id);

      // Assert
      expect(orgIds).toEqual([]);
    });

    test("should count only permanent admin roles, on the user and on the others", async () => {
      // Setup
      const temporaryOwn = await h.factories.organization();
      const temporaryOther = await h.factories.organization();
      const user = await h.factories.user();
      await addMembership({
        orgId: temporaryOwn.id,
        userId: user.id,
        role: OrgMembershipRole.Admin,
        isTemporary: true
      });
      await addMembership({ orgId: temporaryOwn.id, userId: (await h.factories.user()).id });
      await addMembership({ orgId: temporaryOther.id, userId: user.id, role: OrgMembershipRole.Admin });
      await addMembership({
        orgId: temporaryOther.id,
        userId: (await h.factories.user()).id,
        role: OrgMembershipRole.Admin,
        isTemporary: true
      });

      // Action
      const orgIds = await lastAdminIds(user.id);

      // Assert
      expect(orgIds).toEqual([temporaryOther.id]);
    });
  });
});
